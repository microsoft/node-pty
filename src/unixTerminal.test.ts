/**
 * Copyright (c) 2017, Daniel Imms (MIT License).
 * Copyright (c) 2018, Microsoft Corporation (MIT License).
 */

import * as assert from 'assert';
import * as cp from 'child_process';
import * as path from 'path';
import * as tty from 'tty';
import * as fs from 'fs';
import { constants } from 'os';
import { pollUntil } from './testUtils.test';
import { pid } from 'process';
import type { UnixTerminal as UnixTerminalType } from './unixTerminal';

const FIXTURES_PATH = path.normalize(path.join(__dirname, '..', 'fixtures', 'utf8-character.txt'));

if (process.platform !== 'win32') {
  // Dynamic require to avoid loading pty.node on Windows
  // eslint-disable-next-line @typescript-eslint/naming-convention
  const { UnixTerminal } = require('./unixTerminal') as { UnixTerminal: typeof UnixTerminalType };

  describe('UnixTerminal', () => {
    describe('Constructor', () => {
      it('should set a valid pts name', () => {
        const term = new UnixTerminal('/bin/bash', [], {});
        let regExp: RegExp | undefined;
        if (process.platform === 'linux') {
          // https://linux.die.net/man/4/pts
          regExp = /^\/dev\/pts\/\d+$/;
        }
        if (process.platform === 'darwin') {
          // https://developer.apple.com/legacy/library/documentation/Darwin/Reference/ManPages/man4/pty.4.html
          regExp = /^\/dev\/tty[p-sP-S][a-z0-9]+$/;
        }
        if (regExp) {
          assert.ok(regExp.test(term.ptsName), '"' + term.ptsName + '" should match ' + regExp.toString());
        }
        assert.ok(tty.isatty(term.fd));
      });
    });

    describe('PtyForkEncodingOption', () => {
      it('should default to utf8', (done) => {
        const term = new UnixTerminal('/bin/bash', [ '-c', `cat "${FIXTURES_PATH}"` ]);
        term.on('data', (data) => {
          assert.strictEqual(typeof data, 'string');
          assert.strictEqual(data, '\u00E6');
          done();
        });
      });
      it('should return a Buffer when encoding is null', (done) => {
        const term = new UnixTerminal('/bin/bash', [ '-c', `cat "${FIXTURES_PATH}"` ], {
          encoding: null
        });
        term.on('data', (data) => {
          assert.strictEqual(typeof data, 'object');
          assert.ok(data instanceof Buffer);
          assert.strictEqual(0xC3, data[0]);
          assert.strictEqual(0xA6, data[1]);
          done();
        });
      });
      it('should support other encodings', (done) => {
        const text = 'test æ!';
        const term = new UnixTerminal(undefined, ['-c', 'echo "' + text + '"'], {
          encoding: 'base64'
        });
        let buffer = '';
        term.onData((data) => {
          assert.strictEqual(typeof data, 'string');
          buffer += data;
        });
        term.onExit(() => {
          assert.strictEqual(Buffer.alloc(8, buffer, 'base64').toString().replace('\r', '').replace('\n', ''), text);
          done();
        });
      });
    });

    describe('open', () => {
      let term: UnixTerminalType;

      afterEach(() => {
        if (term) {
          term.slave!.destroy();
          term.master!.destroy();
        }
      });

      it('should open a pty with access to a master and slave socket', (done) => {
        term = UnixTerminal.open({});

        let slavebuf = '';
        term.slave!.on('data', (data) => {
          slavebuf += data;
        });

        let masterbuf = '';
        term.master!.on('data', (data) => {
          masterbuf += data;
        });

        pollUntil(() => {
          if (masterbuf === 'slave\r\nmaster\r\n' && slavebuf === 'master\n') {
            done();
            return true;
          }
          return false;
        }, 200, 10);

        term.slave!.write('slave\n');
        term.master!.write('master\n');
      });
    });
    describe('close', () => {
      const term = new UnixTerminal('node');
      it('should exit when terminal is destroyed programmatically', (done) => {
        term.on('exit', (code, signal) => {
          assert.strictEqual(code, 0);
          assert.strictEqual(signal, constants.signals.SIGHUP);
          done();
        });
        term.destroy();
      });
    });
    describe('EAGAIN backpressure', () => {
      let realWrite: typeof fs.write;

      beforeEach(() => {
        realWrite = fs.write;
      });

      afterEach(() => {
        (fs as any).write = realWrite;
      });

      it('should pace retries when the fd keeps returning EAGAIN', (done) => {
        const term = new UnixTerminal('node', [ '-e', 'setInterval(() => {}, 1000)' ]);
        let attempts = 0;
        (fs as any).write = (fd: number, buf: Buffer, offset: number, cb: Function): void => {
          attempts++;
          const err: any = new Error('EAGAIN');
          err.code = 'EAGAIN';
          process.nextTick(() => cb(err));
        };

        term.write('trigger');
        setTimeout(() => {
          (fs as any).write = realWrite;
          term.destroy();
          // At 5ms pacing this is ~20 attempts in 100ms. An immediate re-attempt
          // produces tens of thousands, which is the busy-loop being fixed.
          assert.ok(attempts > 0, 'expected the EAGAIN path to be exercised');
          assert.ok(attempts < 100, `expected paced retries, got ${attempts} attempts in 100ms`);
          done();
        }, 100);
      });

      it('should not write after dispose while a write is in flight', (done) => {
        const term = new UnixTerminal('node', [ '-e', 'setInterval(() => {}, 1000)' ]);
        let attempts = 0;
        let release: (() => void) | undefined;
        (fs as any).write = (fd: number, buf: Buffer, offset: number, cb: Function): void => {
          attempts++;
          const err: any = new Error('EAGAIN');
          err.code = 'EAGAIN';
          // Hold the completion so it lands *after* dispose, as a real in-flight
          // write on the libuv threadpool would.
          release = () => cb(err);
        };

        term.write('trigger');
        setTimeout(() => {
          const before = attempts;
          term.destroy();
          release!();
          setTimeout(() => {
            (fs as any).write = realWrite;
            assert.strictEqual(attempts, before,
              'a write was issued after dispose; the in-flight completion re-armed the retry');
            done();
          }, 50);
        }, 20);
      });
    });

    describe('signals in parent and child', () => {
      it('SIGINT - custom in parent and child', done => {
        // this test is cumbersome - we have to run it in a sub process to
        // see behavior of SIGINT handlers
        const data = `
        var pty = require('./lib/index');
        process.on('SIGINT', () => console.log('SIGINT in parent'));
        var ptyProcess = pty.spawn('node', ['-e', 'process.on("SIGINT", ()=>console.log("SIGINT in child"));setTimeout(() => null, 300);'], {
          name: 'xterm-color',
          cols: 80,
          rows: 30,
          cwd: process.env.HOME,
          env: process.env
        });
        ptyProcess.on('data', function (data) {
          console.log(data);
        });
        setTimeout(() => null, 500);
        console.log('ready', ptyProcess.pid);
        `;
        const buffer: string[] = [];
        const p = cp.spawn('node', ['-e', data]);
        let sub = '';
        p.stdout.on('data', (data) => {
          if (!data.toString().indexOf('ready')) {
            sub = data.toString().split(' ')[1].slice(0, -1);
            setTimeout(() => {
              process.kill(parseInt(sub), 'SIGINT');  // SIGINT to child
              p.kill('SIGINT');                       // SIGINT to parent
            }, 200);
          } else {
            buffer.push(data.toString().replace(/^\s+|\s+$/g, ''));
          }
        });
        p.on('close', () => {
          // handlers in parent and child should have been triggered
          assert.strictEqual(buffer.indexOf('SIGINT in child') !== -1, true);
          assert.strictEqual(buffer.indexOf('SIGINT in parent') !== -1, true);
          done();
        });
      });
      it('SIGINT - custom in parent, default in child', done => {
        // this tests the original idea of the signal(...) change in pty.cc:
        // to make sure the SIGINT handler of a pty child is reset to default
        // and does not interfere with the handler in the parent
        const data = `
        var pty = require('./lib/index');
        process.on('SIGINT', () => console.log('SIGINT in parent'));
        var ptyProcess = pty.spawn('node', ['-e', 'setTimeout(() => console.log("should not be printed"), 300);'], {
          name: 'xterm-color',
          cols: 80,
          rows: 30,
          cwd: process.env.HOME,
          env: process.env
        });
        ptyProcess.on('data', function (data) {
          console.log(data);
        });
        setTimeout(() => null, 500);
        console.log('ready', ptyProcess.pid);
        `;
        const buffer: string[] = [];
        const p = cp.spawn('node', ['-e', data]);
        let sub = '';
        p.stdout.on('data', (data) => {
          if (!data.toString().indexOf('ready')) {
            sub = data.toString().split(' ')[1].slice(0, -1);
            setTimeout(() => {
              process.kill(parseInt(sub), 'SIGINT');  // SIGINT to child
              p.kill('SIGINT');                       // SIGINT to parent
            }, 200);
          } else {
            buffer.push(data.toString().replace(/^\s+|\s+$/g, ''));
          }
        });
        p.on('close', () => {
          // handlers in parent and child should have been triggered
          assert.strictEqual(buffer.indexOf('should not be printed') !== -1, false);
          assert.strictEqual(buffer.indexOf('SIGINT in parent') !== -1, true);
          done();
        });
      });
      it('SIGHUP default (child only)', done => {
        const term = new UnixTerminal('node', [ '-e', `
        console.log('ready');
        setTimeout(()=>console.log('timeout'), 200);`
        ]);
        let buffer = '';
        term.on('data', (data) => {
          if (data === 'ready\r\n') {
            term.kill();
          } else {
            buffer += data;
          }
        });
        term.on('exit', () => {
          // no timeout in buffer
          assert.strictEqual(buffer, '');
          done();
        });
      });
      it('SIGUSR1 - custom in parent and child', done => {
        let pHandlerCalled = 0;
        const handleSigUsr = function(h: any): any {
          return function(): void {
            pHandlerCalled += 1;
            process.removeListener('SIGUSR1', h);
          };
        };
        process.on('SIGUSR1', handleSigUsr(handleSigUsr));

        const term = new UnixTerminal('node', [ '-e', `
        process.on('SIGUSR1', () => {
          console.log('SIGUSR1 in child');
        });
        console.log('ready');
        setTimeout(()=>null, 200);`
        ]);
        let buffer = '';
        term.on('data', (data) => {
          if (data === 'ready\r\n') {
            process.kill(process.pid, 'SIGUSR1');
            term.kill('SIGUSR1');
          } else {
            buffer += data;
          }
        });
        term.on('exit', () => {
          // should have called both handlers and only once
          assert.strictEqual(pHandlerCalled, 1);
          assert.strictEqual(buffer, 'SIGUSR1 in child\r\n');
          done();
        });
      });
    });
    describe('spawn', () => {
      if (process.platform === 'linux') {
        it('should not leak pty file descriptors to child processes', (done) => {
          // Spawn 3 ptys - the 3rd should not see FDs from the first two
          const gap: number[] = [];
          for (let i = 0; i < 256; i++) {
            gap.push(fs.openSync('/dev/null', 'r'));
          }
          const ptys: UnixTerminalType[] = [];
          try {
            for (let i = 0; i < 3; i++) {
              if (i === 2) {
                // Keep enough FDs open to require multiple getdents64 batches.
                gap.splice(0, 32).forEach(fd => fs.closeSync(fd));
              }
              ptys.push(new UnixTerminal('/bin/bash', [], {}));
            }
          } finally {
            gap.forEach(fd => fs.closeSync(fd));
          }

          let output = '';
          ptys[2].onData((data) => {
            output += data;
          });

          // Check for ptmx FDs in the 3rd terminal's shell
          ptys[2].write('echo "PTMX_COUNT:$(file /proc/$$/fd/* 2>/dev/null | grep -c ptmx)"\n');

          setTimeout(() => {
            for (const pty of ptys) {
              pty.kill();
            }
            // Extract the count from output - should be 0
            const match = output.match(/PTMX_COUNT:(\d+)/);
            assert.ok(match, `Could not find PTMX_COUNT in output: ${output}`);
            assert.strictEqual(match![1], '0', `Expected 0 ptmx FDs but got ${match![1]}`);
            done();
          }, 1000);
        });
      }
      if (process.platform === 'darwin') {
        it('should return the name of the process', (done) => {
          const term = new UnixTerminal('/bin/echo');
          assert.strictEqual(term.process, '/bin/echo');
          term.on('exit', () => done());
          term.destroy();
        });
        it('should return the name of the sub process', (done) => {
          const data = `
          var pty = require('./lib/index');
          var ptyProcess = pty.spawn('zsh', ['-c', 'python3'], {
            env: process.env
          });
          ptyProcess.on('data', function (data) {
            if (ptyProcess.process === 'Python') {
              console.log('title', ptyProcess.process);
              console.log('ready', ptyProcess.pid);
            }
          });
          `;
          const p = cp.spawn('node', ['-e', data]);
          let sub = '';
          let pid = '';
          p.stdout.on('data', (data) => {
            const lines = data.toString().split('\n');
            for (const line of lines) {
              if (line.startsWith('title ')) {
                sub = line.split(' ')[1];
              } else if (line.startsWith('ready ')) {
                pid = line.split(' ')[1];
                process.kill(parseInt(pid), 'SIGINT');
                p.kill('SIGINT');
              }
            }
          });
          p.on('exit', () => {
            assert.notStrictEqual(pid, '');
            assert.strictEqual(sub, 'Python');
            done();
          });
        });
        it('should close on exec', (done) => {
          const data = `
          var pty = require('./lib/index');
          var ptyProcess = pty.spawn('node', ['-e', 'setTimeout(() => console.log("hello from terminal"), 300);']);
          ptyProcess.on('data', function (data) {
            console.log(data);
          });
          setTimeout(() => null, 500);
          console.log('ready', ptyProcess.pid);
          `;
          const buffer: string[] = [];
          const readFd = fs.openSync(FIXTURES_PATH, 'r');
          const p = cp.spawn('node', ['-e', data], {
            stdio: ['ignore', 'pipe', 'pipe', readFd]
          });
          let sub = '';
          p.stdout!.on('data', (data) => {
            if (!data.toString().indexOf('ready')) {
              sub = data.toString().split(' ')[1].slice(0, -1);
              try {
                fs.statSync(`/proc/${sub}/fd/${readFd}`);
                done('not reachable');
              } catch (error) {
                assert.notStrictEqual((error as NodeJS.ErrnoException).message.indexOf('ENOENT'), -1);
              }
              setTimeout(() => {
                process.kill(parseInt(sub), 'SIGINT');  // SIGINT to child
                p.kill('SIGINT');                       // SIGINT to parent
              }, 200);
            } else {
              buffer.push(data.toString().replace(/^\s+|\s+$/g, ''));
            }
          });
          p.on('close', () => {
            done();
          });
        });
        it('should not leak /dev/ptmx file descriptors after pty exit', async function(): Promise<void> {
          this.timeout(30000);

          const getPtmxFDCount = (): number => {
            try {
              const output = cp.execSync(`lsof -p ${process.pid} 2>/dev/null`, { encoding: 'utf8' });
              return output.split('\n').filter(line => line.includes('ptmx')).length;
            } catch {
              return 0;
            }
          };

          const initialCount = getPtmxFDCount();
          for (let i = 0; i < 20; i++) {
            const term = new UnixTerminal('/bin/bash', ['-c', 'echo hello']);
            await new Promise<void>(resolve => {
              term.onExit(() => {
                term.destroy();
                resolve();
              });
            });
          }

          await new Promise(r => setTimeout(r, 500));

          const finalCount = getPtmxFDCount();
          assert.ok(
            finalCount <= initialCount,
            `Leaked ${finalCount - initialCount} /dev/ptmx FDs after spawning 20 PTYs (initial: ${initialCount}, final: ${finalCount})`
          );
        });
        it('should not leak kqueue file descriptors after pty exit', async function(): Promise<void> {
          this.timeout(30000);

          const getKqueueFDCount = (): number => {
            try {
              const output = cp.execSync(`lsof -p ${process.pid} 2>/dev/null`, { encoding: 'utf8' });
              return output.split('\n').filter(line => line.includes('KQUEUE')).length;
            } catch {
              return 0;
            }
          };

          const initialCount = getKqueueFDCount();
          for (let i = 0; i < 20; i++) {
            const term = new UnixTerminal('/bin/bash', ['-c', 'echo hello']);
            await new Promise<void>(resolve => {
              term.onExit(() => {
                term.destroy();
                resolve();
              });
            });
          }

          await new Promise(r => setTimeout(r, 500));

          const finalCount = getKqueueFDCount();
          assert.ok(
            finalCount <= initialCount,
            `Leaked ${finalCount - initialCount} kqueue FDs after spawning 20 PTYs (initial: ${initialCount}, final: ${finalCount})`
          );
        });
      }
      it('should handle exec() errors', (done) => {
        const term = new UnixTerminal('/bin/bogus.exe', []);
        term.on('exit', (code, signal) => {
          assert.strictEqual(code, 1);
          done();
        });
      });
      it('should handle chdir() errors', (done) => {
        const term = new UnixTerminal('/bin/echo', [], { cwd: '/nowhere' });
        term.on('exit', (code, signal) => {
          assert.strictEqual(code, 1);
          done();
        });
      });
      it('should not leak child process', (done) => {
        const count = cp.execSync('ps -ax | grep node | wc -l');
        const term = new UnixTerminal('node', [ '-e', `
          console.log('ready');
          setTimeout(()=>console.log('timeout'), 200);`
        ]);
        term.on('data', async (data) => {
          if (data === 'ready\r\n') {
            process.kill(term.pid, 'SIGINT');
            await setTimeout(() => null, 1000);
            const newCount = cp.execSync('ps -ax | grep node | wc -l');
            assert.strictEqual(count.toString(), newCount.toString());
            done();
          }
        });
      });
    });
  });
}
