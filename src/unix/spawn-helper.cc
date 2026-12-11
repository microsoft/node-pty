#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

int main (int argc, char** argv) {
  // Make the pty slave (already our stdin) the controlling terminal. We are a
  // session leader thanks to POSIX_SPAWN_SETSID, so TIOCSCTTY is all we need.
  // Reopening the slave by path would also work, but on macOS that open()
  // waits for carrier, and carrier is gone once the master is closed. If the
  // parent died right after spawning us, the open() would never return and
  // we would be left behind forever.
  ioctl(STDIN_FILENO, TIOCSCTTY, 0);

  char *cwd = argv[1];
  char *file = argv[2];
  argv = &argv[2];

  if (strlen(cwd) && chdir(cwd) == -1) {
    _exit(1);
  }

  execvp(file, argv);
  return 1;
}
