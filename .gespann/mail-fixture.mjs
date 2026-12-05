import { createServer } from 'node:net';
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export async function startMailFixture(shouldStall = () => false) {
  mkdirSync('/transport/mail', { recursive: true });
  const server = createServer((socket) => {
    // Accept the connection but withhold the SMTP greeting until the client times out.
    if (shouldStall()) return;
    let buffer = '', data = '', inData = false, from = '', to = [];
    socket.setEncoding('utf8');
    socket.write('220 fixture ESMTP\r\n');
    socket.on('data', chunk => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\r\n')) !== -1) {
        let line = buffer.slice(0, i); buffer = buffer.slice(i + 2);
        if (inData) {
          if (line === '.') {
            const id = `${Date.now()}-${randomUUID()}`;
            const path = `/transport/mail/${id}.json`;
            writeFileSync(`${path}.tmp`, JSON.stringify({ from, to, data }));
            renameSync(`${path}.tmp`, path);
            data = ''; inData = false; socket.write('250 queued\r\n');
          } else { if (line.startsWith('..')) line = line.slice(1); data += line + '\n'; }
        } else if (/^EHLO\b/i.test(line)) socket.write('250 fixture\r\n');
        else if (/^HELO\b/i.test(line)) socket.write('250 fixture\r\n');
        else if (/^MAIL FROM:/i.test(line)) { from = line; to = []; socket.write('250 ok\r\n'); }
        else if (/^RCPT TO:/i.test(line)) { to.push(line); socket.write('250 ok\r\n'); }
        else if (/^DATA$/i.test(line)) { inData = true; socket.write('354 send data\r\n'); }
        else if (/^QUIT$/i.test(line)) socket.end('221 bye\r\n');
        else if (/^RSET$/i.test(line)) { data = ''; to = []; socket.write('250 ok\r\n'); }
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The mail fixture has no TCP port.");
  process.env.SMTP_URL = `smtp://127.0.0.1:${address.port}`;
  process.env.MAIL_FROM = 'gespann fixture <noreply@example.test>';
}
