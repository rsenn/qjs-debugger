/* attach-target.js: stands in for a quickjs build with debugger-on-signal: SIGUSR1 opens a
 * listener on an ephemeral port of 127.0.0.1 (what test/run.sh attach-pid looks for) */
import { Socket, SockAddr, AF_INET, SOCK_STREAM } from 'sockets';
import { signal, SIGUSR1, setTimeout } from 'os';
import process from 'process';

let sock;
signal(SIGUSR1, () => {
  sock = new Socket(AF_INET, SOCK_STREAM);
  sock.bind(new SockAddr(AF_INET, '127.0.0.1', 0));
  sock.listen(1);
  console.log('listening');
});
const keep = () => setTimeout(keep, 100);
keep();
setTimeout(() => process.exit(0), 20000);
