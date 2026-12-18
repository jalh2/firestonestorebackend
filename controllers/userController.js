const User = require('../models/User');
const crypto = require('crypto');
const { signToken } = require('../middleware/authMiddleware');
const { logAction } = require('../utils/auditLogger');

const registerUser = async (req, res) => {
  try {
    const { username, password, userType, store } = req.body;

    // Check if user already exists in the same store
    const existingUser = await User.findOne({ username, store });
    if (existingUser) {
      return res.status(400).json({ error: 'Username already exists in this store' });
    }

    // Create new user
    const user = new User({
      username,
      password,
      userType: userType || 'employee',
      store
    });

    try {
      await user.save();
    } catch (saveError) {
      // Handle duplicate key error specifically
      if (saveError.code === 11000) {
        // If the error contains information about the username field only
        if (saveError.message.includes('username_1')) {
          console.log('Detected old index conflict. Attempting to resolve...');
          
          // Check if another user with this username exists in a different store
          const conflictUser = await User.findOne({ username });
          if (conflictUser && conflictUser.store !== store) {
            // This is the case we want to allow - same username, different store
            // Force save by bypassing Mongoose validation
            await User.collection.insertOne({
              username,
              password: user.password,
              salt: user.salt,
              userType: user.userType || 'employee',
              store,
              createdAt: new Date()
            });
            
            await logAction({
              req,
              action: 'USER_REGISTER',
              category: 'USERS',
              store,
              targetType: 'User',
              targetId: username,
              summary: `Registered user "${username}" (${userType || 'employee'}) in store "${store}"`,
              details: { username, userType: userType || 'employee', store }
            });

            // Return the created user
            return res.status(201).json({ 
              username: username,
              userType: userType || 'employee',
              store: store
            });
          } else {
            // Some other duplicate key issue
            return res.status(400).json({ error: 'Username conflict. Please try a different username.' });
          }
        } else {
          // Some other duplicate key issue
          return res.status(400).json({ error: 'Username already exists in this store' });
        }
      }
      // For other errors, just pass through
      throw saveError;
    }

    await logAction({
      req,
      action: 'USER_REGISTER',
      category: 'USERS',
      store: user.store,
      targetType: 'User',
      targetId: user._id,
      summary: `Registered user "${user.username}" (${user.userType}) in store "${user.store}"`,
      details: { username: user.username, userType: user.userType, store: user.store }
    });

    res.status(201).json({ 
      username: user.username,
      userType: user.userType,
      store: user.store
    });
  } catch (error) {
    console.error('User registration error:', error);
    res.status(400).json({ error: error.message });
  }
};

const loginUser = async (req, res) => {
  try {
    const { username, password, store } = req.body;

    // Find user by username and store combination
    const user = await User.findOne({ username, store });
    if (!user) {
      await logAction({
        req,
        action: 'USER_LOGIN_FAILED',
        category: 'AUTH',
        store: store || '',
        targetType: 'User',
        targetId: username || '',
        summary: `Failed login attempt for "${username || 'unknown'}" in store "${store || 'unknown'}" (user not found)`,
        details: { username: username || '', store: store || '', reason: 'User not found for this store' },
        status: 'FAILURE',
        actorOverride: { username: username || 'unknown', userType: 'unknown', store: store || '' }
      });
      return res.status(400).json({ error: 'User not found for this store' });
    }

    // Check password using the comparePassword method from our schema
    const isMatch = user.comparePassword(password);
    if (!isMatch) {
      await logAction({
        req,
        action: 'USER_LOGIN_FAILED',
        category: 'AUTH',
        store: user.store,
        targetType: 'User',
        targetId: user._id,
        summary: `Failed login attempt for "${user.username}" in store "${user.store}" (invalid password)`,
        details: { username: user.username, store: user.store, reason: 'Invalid password' },
        status: 'FAILURE',
        actorOverride: { username: user.username, userType: user.userType, store: user.store }
      });
      return res.status(400).json({ error: 'Invalid password' });
    }

    const token = signToken(user);

    await logAction({
      req,
      action: 'USER_LOGIN',
      category: 'AUTH',
      store: user.store,
      targetType: 'User',
      targetId: user._id,
      summary: `User "${user.username}" (${user.userType}) logged in to store "${user.store}"`,
      details: { username: user.username, userType: user.userType, store: user.store },
      status: 'SUCCESS',
      actorOverride: { username: user.username, userType: user.userType, store: user.store }
    });

    res.json({
      _id: user._id,
      username: user.username,
      userType: user.userType,
      store: user.store,
      token
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const logoutUser = async (req, res) => {
  try {
    const actor = req.actor || {
      username: req.body?.username || 'unknown',
      userType: req.body?.userType || 'unknown',
      store: req.body?.store || ''
    };

    await logAction({
      req,
      action: 'USER_LOGOUT',
      category: 'AUTH',
      store: actor.store || req.body?.store || '',
      targetType: 'User',
      targetId: actor.username,
      summary: `User "${actor.username}" logged out`,
      details: { username: actor.username, userType: actor.userType, store: actor.store },
      actorOverride: actor
    });

    res.json({ message: 'Logged out successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const getUsers = async (req, res) => {
  try {
    const users = await User.find({}, 'username userType store');
    res.json(users);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const updateUserType = async (req, res) => {
  try {
    const { userId } = req.params;
    const { userType } = req.body;

    if (!['admin', 'employee', 'manager'].includes(userType)) {
      return res.status(400).json({ error: 'Invalid user type' });
    }

    const existingUser = await User.findById(userId).lean();
    if (!existingUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = await User.findByIdAndUpdate(
      userId,
      { userType },
      { new: true, runValidators: true }
    );

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    await logAction({
      req,
      action: 'USER_ROLE_UPDATE',
      category: 'USERS',
      store: user.store,
      targetType: 'User',
      targetId: user._id,
      summary: `Changed role for "${user.username}" from "${existingUser.userType}" to "${user.userType}"`,
      details: {
        username: user.username,
        store: user.store,
        oldRole: existingUser.userType,
        newRole: user.userType
      }
    });

    res.json({
      username: user.username,
      userType: user.userType,
      store: user.store
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const getStores = async (req, res) => {
  try {
    const stores = await User.distinct('store');
    res.json(stores);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const changePassword = async (req, res) => {
  try {
    const { userId } = req.params;
    const { password } = req.body;

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    user.password = password;
    await user.save();

    await logAction({
      req,
      action: 'USER_PASSWORD_CHANGE',
      category: 'USERS',
      store: user.store,
      targetType: 'User',
      targetId: user._id,
      summary: `Password changed for user "${user.username}" in store "${user.store}"`,
      details: { username: user.username, store: user.store }
    });

    res.json({ message: 'Password updated successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const deleteUser = async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    await User.findByIdAndDelete(userId);

    await logAction({
      req,
      action: 'USER_DELETE',
      category: 'USERS',
      store: user.store,
      targetType: 'User',
      targetId: user._id,
      summary: `Deleted user "${user.username}" (${user.userType}) from store "${user.store}"`,
      details: { username: user.username, userType: user.userType, store: user.store }
    });

    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const getUsersByStore = async (req, res) => {
  try {
    const { store } = req.params;
    const users = await User.find({ store }, 'username');
    res.json(users.map(user => user.username));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

const deleteStore = async (req, res) => {
  try {
    const { store } = req.params;
    
    // Find all users associated with this store
    const users = await User.find({ store });
    
    if (users.length === 0) {
      return res.status(404).json({ error: 'Store not found or has no users' });
    }
    
    // Delete all users associated with this store
    await User.deleteMany({ store });

    await logAction({
      req,
      action: 'STORE_DELETE',
      category: 'USERS',
      store,
      targetType: 'Store',
      targetId: store,
      summary: `Deleted store "${store}" and ${users.length} associated user(s)`,
      details: {
        store,
        deletedUsers: users.length,
        usernames: users.map((u) => u.username)
      }
    });
    
    res.json({ 
      message: `Store "${store}" deleted successfully along with ${users.length} user(s)`,
      deletedUsers: users.length
    });
  } catch (error) {
    console.error('Error deleting store:', error);
    res.status(500).json({ error: error.message });
  }
};

module.exports = {
  registerUser,
  loginUser,
  logoutUser,
  getUsers,
  updateUserType,
  getStores,
  changePassword,
  deleteUser,
  getUsersByStore,
  deleteStore
};
