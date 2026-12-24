/**
 * In-process LDAPS server for tests, on a real TLS socket: simple bind, equality search, unbind (RFC 4511,
 * https://www.rfc-editor.org/rfc/rfc4511), BER with definite lengths only. A reduced copy of the idea of gcp-core's own
 * test server, which its packages do not export. The certificate is made with openssl at each run; no key is committed.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

export interface LdapEntry {
  dn: string;
  [attribute: string]: string;
}

function testCertificate() {
  const dir = mkdtempSync(path.join(tmpdir(), 'gca-ldap-'));
  try {
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1'],
        ...['-subj', '/CN=ldap-test', '-addext', 'subjectAltName=IP:127.0.0.1'],
        ...['-keyout', key, '-out', cert],
      ],
      { stdio: 'ignore' },
    );
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Node {
  tag: number;
  value: Buffer;
  end: number;
}

function read(buf: Buffer, at = 0): Node | undefined {
  if (buf.length < at + 2) return undefined;
  let length = buf[at + 1];
  let start = at + 2;
  if (length >= 0x80) {
    const n = length - 0x80;
    if (buf.length < start + n) return undefined;
    length = buf.readUIntBE(start, n);
    start += n;
  }
  if (buf.length < start + length) return undefined;
  return {
    tag: buf[at],
    value: buf.subarray(start, start + length),
    end: start + length,
  };
}

function children(node: Node): Node[] {
  const out: Node[] = [];
  for (let at = 0; at < node.value.length; ) {
    const child = read(node.value, at)!;
    out.push(child);
    at = child.end;
  }
  return out;
}

function tlv(tag: number, ...parts: Array<Buffer | string>): Buffer {
  const value = Buffer.concat(parts.map(p => Buffer.from(p as string)));
  const head = Buffer.from([tag, 0x84, 0, 0, 0, 0]);
  head.writeUInt32BE(value.length, 2);
  return Buffer.concat([head, value]);
}

const result = (tag: number, code: number) =>
  tlv(tag, tlv(0x0a, Buffer.from([code])), tlv(0x04), tlv(0x04));

/**
 * Serves `state.entries`, read at each search: an entry matches when it is under the base and has the searched value.
 * `state.bindCode` refuses the bind, `state.down` drops every new connection.
 */
export async function fakeLdap() {
  const state = { entries: [] as LdapEntry[], bindCode: 0, down: false };
  const certificate = testCertificate();
  const sockets = new Set<net.Socket>();
  const server = tls.createServer(certificate, socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    if (state.down) {
      socket.destroy();
      return;
    }
    let buffer = Buffer.alloc(0);
    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      for (let m = read(buffer); m; m = read(buffer)) {
        buffer = buffer.subarray(m.end);
        const [id, op] = children(m);
        const send = (body: Buffer) =>
          socket.write(tlv(0x30, tlv(0x02, id.value), body));
        if (op.tag === 0x60) send(result(0x61, state.bindCode));
        if (op.tag !== 0x63) continue;
        const parts = children(op);
        const base = parts[0].value.toString().toLowerCase();
        // The configured filters are a single equality (tag 0xa3).
        const [attribute, value] = children(parts[6]).map(n =>
          n.value.toString(),
        );
        const wanted = children(parts[7]).map(n => n.value.toString());
        for (const entry of state.entries) {
          if (!entry.dn.toLowerCase().endsWith(base)) continue;
          if (entry[attribute] !== value) continue;
          const attributes = wanted
            .filter(a => entry[a] !== undefined)
            .map(a => tlv(0x30, tlv(0x04, a), tlv(0x31, tlv(0x04, entry[a]))));
          send(tlv(0x64, tlv(0x04, entry.dn), tlv(0x30, ...attributes)));
        }
        send(result(0x65, 0));
      }
    });
  });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    state,
    url: `ldaps://127.0.0.1:${port}`,
    ca: certificate.cert,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
