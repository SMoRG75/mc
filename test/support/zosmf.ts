import { createHash } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Session } from '@zowe/imperative';
import { DsProvider } from '../../src/providers/dsProvider';
import { UssProvider } from '../../src/providers/ussProvider';
import type { SessionManager } from '../../src/zowe/sessions';
import { zosmfHost } from '../../src/zowe/zosApi';

/** `tag` is what `chtag -p` prints first: a code set, `binary`, or nothing. */
export interface StoredFile { bytes: Buffer; tag?: string }

/**
 * Text in an EBCDIC page, standing in for the real bytes: read back in another
 * page than it was written in, it has to come out as something else.
 */
export const inPage = (page: string, text: string): Buffer => Buffer.from(`${page}|${text}`, 'utf8');

/**
 * A z/OSMF with the USS files in `/u/me` and the members of `USER.LIB` it is
 * given: tags, conversion, ETags and If-Match as z/OSMF has them.
 */
export async function fakeZosmf(files: { uss?: Record<string, StoredFile>; members?: Record<string, StoredFile> }) {
  const uss = files.uss ?? {};
  const members = files.members ?? {};
  const requests: { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer }[] = [];
  const behaviour = {
    /** An older or simpler server: neither sends an ETag nor looks at one. */
    etags: true,
    /** `chtag` itself fails. */
    tags: true,
    /** Runs before a content PUT is looked at: somebody else getting in first. */
    beforeWrite: undefined as (() => void) | undefined,
  };
  const etagOf = (file: StoredFile) => createHash('md5').update(file.bytes).digest('hex').toUpperCase();

  const content = (store: Record<string, StoredFile>, name: string, req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => {
    const type = String(req.headers['x-ibm-data-type'] ?? '');
    const page = /fileEncoding=([\w-]+)/i.exec(type)?.[1] ?? 'IBM-1047';
    if (req.method === 'PUT') {
      behaviour.beforeWrite?.();
      const before = store[name];
      const wanted = req.headers['if-match'];
      if (behaviour.etags && wanted && (!before || etagOf(before) !== wanted)) {
        res.statusCode = 412;
        res.end();
        return;
      }
      store[name] = { ...before, bytes: type.startsWith('binary') ? body : inPage(page, body.toString('utf8')) };
      if (behaviour.etags) res.setHeader('ETag', etagOf(store[name]!));
      res.statusCode = before ? 204 : 201;
      res.end();
      return;
    }
    const file = store[name];
    if (!file) {
      res.statusCode = 404;
      res.end('{}');
      return;
    }
    if (behaviour.etags) res.setHeader('ETag', etagOf(file));
    if (type.startsWith('binary')) {
      res.end(file.bytes);
      return;
    }
    const text = file.bytes.toString('utf8');
    res.end(text.startsWith(`${page}|`) ? text.slice(page.length + 1) : `not ${page}`);
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      const url = new URL(req.url ?? '', 'http://x');
      const path = decodeURIComponent(url.pathname);
      const json = (value: unknown) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(value));
      };

      const ussName = /^\/zosmf\/restfiles\/fs\/+u\/me\/(.+)$/.exec(path)?.[1];
      if (ussName && String(req.headers['content-type']).includes('json')) {
        const file = uss[ussName];
        const asked = JSON.parse(body.toString()) as { action: string; type?: string; codeset?: string };
        if (!behaviour.tags || !file) {
          res.statusCode = 500;
          json({ message: 'chtag failed' });
        } else if (asked.action === 'list') {
          const tag = !file.tag ? '- untagged    T=off' : file.tag === 'binary' ? 'b binary      T=off' : `t ${file.tag}   T=on `;
          json({ stdout: [`${tag} /u/me/${ussName}`] });
        } else {
          file.tag = asked.type === 'binary' ? 'binary' : asked.codeset;
          json({});
        }
      } else if (ussName) {
        content(uss, ussName, req, body, res);
      } else if (path === '/zosmf/restfiles/fs') {
        json({ items: Object.entries(uss).map(([name, { bytes }]) => ({ name, mode: '-rw-r--r--', size: bytes.length })) });
      } else if (path === '/zosmf/restfiles/ds/USER.LIB/member') {
        json({ items: Object.keys(members).map((member) => ({ member })), returnedRows: Object.keys(members).length });
      } else if (path === '/zosmf/restfiles/ds') {
        json({ items: [{ dsname: 'USER.LIB', dsorg: 'PO', recfm: 'FB', lrecl: '80' }], returnedRows: 1 });
      } else {
        const member = /^\/zosmf\/restfiles\/ds\/USER\.LIB\((.+)\)$/.exec(path)?.[1];
        if (member) content(members, member, req, body, res);
        else {
          res.statusCode = 404;
          res.end('{}');
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const session = new Session({
    hostname: '127.0.0.1', port: (server.address() as AddressInfo).port,
    protocol: 'http', type: 'basic', user: 'user', password: 'p', rejectUnauthorized: false,
  });
  const sessions = {
    host: async () => zosmfHost(session),
    fileService: <T>(_session: unknown, call: () => Promise<T>) => call(),
  } as unknown as SessionManager;
  const settings = { pageSize: () => 100, binaryExtensions: () => ['.zip'] };
  return {
    uss: new UssProvider(sessions, settings),
    ds: new DsProvider(sessions, { ...settings, defaultFilter: () => '' }),
    files: uss, members, requests, behaviour,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

export type FakeZosmf = Awaited<ReturnType<typeof fakeZosmf>>;
