require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const { MONGODB_URI, JWT_SECRET, PORT = 3000 } = process.env;
if (!MONGODB_URI || !JWT_SECRET) throw new Error('Set MONGODB_URI and JWT_SECRET in .env');

const User = mongoose.model('User', new mongoose.Schema({
  username: { type: String, unique: true, required: true },
  password: { type: String, required: true },
}));
const Message = mongoose.model('Message', new mongoose.Schema({
  from: { type: String, index: true },
  to: { type: String, index: true },
  text: String,
  group: Boolean,
  file: { data: String, name: String },
  readBy: [String],
  reply: { from: String, text: String },
  edited: Boolean,
  deleted: Boolean,
  status: { type: String, default: 'sent' }, // sent, delivered, read
}, { timestamps: true }));

const Group = mongoose.model('Group', new mongoose.Schema({ name: String, members: [String] }));
const myGroup = (id, me) => mongoose.isValidObjectId(id) ? Group.findOne({ _id: id, members: me }) : null;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 3e6 });
app.use(express.json());
app.use(express.static('public'));

const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);
const session = u => ({
  token: jwt.sign({ name: u.username }, JWT_SECRET, { expiresIn: '7d' }),
  username: u.username,
});
function auth(req, res, next) {
  try {
    req.me = jwt.verify((req.headers.authorization || '').slice(7), JWT_SECRET).name;
    next();
  } catch { res.status(401).json({ error: 'Please log in again.' }); }
}

app.post('/api/register', wrap(async (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!/^[a-z0-9_]{3,20}$/.test(username) || password.length < 8)
    return res.status(400).json({ error: 'Username: 3-20 letters, numbers or _. Password: 8+ characters.' });
  if (await User.exists({ username })) return res.status(409).json({ error: 'That username is taken.' });
  res.json(session(await User.create({ username, password: await bcrypt.hash(password, 10) })));
}));

app.post('/api/login', wrap(async (req, res) => {
  const user = await User.findOne({ username: String(req.body.username || '').trim().toLowerCase() });
  if (!user || !(await bcrypt.compare(String(req.body.password || ''), user.password)))
    return res.status(401).json({ error: 'Wrong username or password.' });
  res.json(session(user));
}));

const online = new Map(); // username -> open connections

app.get('/api/users', auth, wrap(async (req, res) => {
  const users = await User.find({ username: { $ne: req.me } }, 'username').sort('username');
  const unread = await Message.aggregate([
    { $match: { to: req.me, status: { $ne: 'read' } } },
    { $group: { _id: '$from', n: { $sum: 1 } } },
  ]);
  const groups = await Group.find({ members: req.me });
  const groupList = await Promise.all(groups.map(async g => ({
    username: g.id, name: g.name, group: true, members: g.members,
    unread: await Message.countDocuments({ to: g.id, from: { $ne: req.me }, readBy: { $ne: req.me } }),
  })));
  const lastOf = async q => {
    const m = await Message.findOne(q, 'from text file.name createdAt').sort({ createdAt: -1 });
    return m && { from: m.from, text: m.text || '📎 ' + m.file?.name, at: m.createdAt };
  };
  const all = [...groupList, ...users.map(u => ({
    username: u.username,
    online: online.has(u.username),
    unread: unread.find(x => x._id === u.username)?.n || 0,
  }))];
  await Promise.all(all.map(async c => {
    c.last = await lastOf(c.group ? { to: c.username, group: true }
      : { $or: [{ from: req.me, to: c.username }, { from: c.username, to: req.me }] });
  }));
  res.json(all.sort((a, b) => new Date(b.last?.at || 0) - new Date(a.last?.at || 0)));
}));

app.post('/api/groups', express.json(), auth, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 40);
  const asked = [].concat(req.body.members || []).map(m => String(m).trim().toLowerCase());
  const found = await User.find({ username: { $in: asked } }, 'username');
  const members = [...new Set([req.me, ...found.map(u => u.username)])];
  if (!name || members.length < 2) return res.status(400).json({ error: 'Add a name and at least one existing user.' });
  const g = await Group.create({ name, members });
  io.to(members).emit('refresh');
  res.json({ id: g.id });
}));

app.get('/api/messages/:other', auth, wrap(async (req, res) => {
  const other = String(req.params.other);
  const query = await myGroup(other, req.me)
    ? { to: other, group: true }
    : { $or: [{ from: req.me, to: other }, { from: other, to: req.me }] };
  const list = await Message.find(query).sort({ createdAt: -1 }).limit(50);
  res.json(list.reverse());
}));

io.use((socket, next) => {
  try {
    socket.me = jwt.verify(socket.handshake.auth.token, JWT_SECRET).name;
    next();
  } catch { next(new Error('unauthorized')); }
});

io.on('connection', async socket => {
  const me = socket.me;
  const safe = fn => async (...args) => { try { await fn(...args); } catch (e) { console.error(e); } };
  socket.join(me);
  online.set(me, (online.get(me) || 0) + 1);
  io.emit('presence', { username: me, online: true });

  socket.on('send', safe(async (data, ack) => {
    const to = String(data?.to || '');
    const text = String(data?.text || '').trim().slice(0, 4000);
    let file;
    if (typeof data?.file?.data === 'string' && data.file.data.length <= 2.8e6
        && /^data:[\w.+\/-]*(;[\w=.,+-]+)*;base64,/.test(data.file.data))
      file = { data: data.file.data, name: String(data.file.name || 'file').slice(0, 100) };
    if (!text && !file) return;
    const group = await myGroup(to, me);
    if (!group && (to === me || !(await User.exists({ username: to })))) return;
    let reply;
    const o = mongoose.isValidObjectId(data.replyTo) && await Message.findById(data.replyTo);
    if (o && !o.deleted && (group ? o.group && o.to === to
        : !o.group && ((o.from === me && o.to === to) || (o.from === to && o.to === me))))
      reply = { from: o.from, text: (o.text || '📎 ' + o.file?.name).slice(0, 100) };
    const msg = await Message.create({ from: me, to, text, file, reply, group: !!group,
      status: !group && online.has(to) ? 'delivered' : 'sent' });
    io.to(group ? group.members : [to, me]).emit('message', msg);
    if (typeof ack === 'function') ack();
  }));
  const change = async (id, apply) => {
    if (!mongoose.isValidObjectId(id)) return;
    const m = await Message.findOne({ _id: id, from: me, deleted: { $ne: true } });
    if (!m) return;
    const group = m.group && await myGroup(m.to, me);
    if (m.group && !group) return;
    apply(m);
    await m.save();
    io.to(group ? group.members : [m.to, me]).emit('changed');
  };
  socket.on('edit', safe(async data => {
    const text = String(data?.text || '').trim().slice(0, 4000);
    if (text) await change(data.id, m => { m.text = text; m.edited = true; });
  }));
  socket.on('delete', safe(id => change(id, m => {
    m.text = 'This message was deleted'; m.file = undefined; m.deleted = true;
  })));
  socket.on('typing', safe(async to => {
    to = String(to);
    const group = await myGroup(to, me);
    socket.to(group ? group.members : to).emit('typing', { chat: group ? to : me, from: me });
  }));
  socket.on('read', safe(async from => {
    from = String(from);
    if (await myGroup(from, me))
      return Message.updateMany({ to: from, from: { $ne: me } }, { $addToSet: { readBy: me } });
    await Message.updateMany({ from, to: me, status: { $ne: 'read' } }, { status: 'read' });
    io.to(from).emit('status', { by: me, status: 'read' });
  }));
  socket.on('disconnect', () => {
    const n = online.get(me) - 1;
    if (n > 0) return online.set(me, n);
    online.delete(me);
    io.emit('presence', { username: me, online: false });
  });

  await safe(async () => {
    const waiting = await Message.distinct('from', { to: me, status: 'sent' });
    await Message.updateMany({ to: me, status: 'sent' }, { status: 'delivered' });
    waiting.forEach(u => io.to(u).emit('status', { by: me, status: 'delivered' }));
  })();
});

app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Something went wrong. Try again.' }); });
mongoose.connect(MONGODB_URI).then(() =>
  server.listen(PORT, () => console.log(`Paradise Chat on http://localhost:${PORT}`)));
