/** attach-parse.test.js: the socket lists of attach.js on systems without /proc (canned output) */
import { exit } from 'std';
import { parseLsof, parseSs } from '../attach.js';

const same = (a, b) => JSON.stringify(a) == JSON.stringify(b);
const lsof = 'p4711\nf5\nn127.0.0.1:40123\nf6\nn[::1]:40124\nf7\nn*:8080\n';
const ss = `State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0      1          127.0.0.1:40123      0.0.0.0:*    users:(("qjsm",pid=4711,fd=5))
LISTEN 0      1            0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=47110,fd=3))
`;

let ok = same(parseLsof(lsof), [{ host: '127.0.0.1', port: 40123 }, { host: '::1', port: 40124 }, { host: '127.0.0.1', port: 8080 }]);
ok = same(parseSs(ss, 4711), [{ host: '127.0.0.1', port: 40123 }]) && ok;

console.log(ok ? 'ok   socket lists' : 'FAIL socket lists');
exit(ok ? 0 : 1);
