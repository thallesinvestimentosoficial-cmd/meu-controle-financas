const fs = require('node:fs');
const path = 'public/apple-touch-icon.b64';
const encoded = fs.readFileSync(path, 'utf8').trim();
fs.writeFileSync('public/apple-touch-icon.png', Buffer.from(encoded, 'base64'));
fs.unlinkSync(path);
