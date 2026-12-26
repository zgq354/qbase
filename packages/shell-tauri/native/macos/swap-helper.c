#include <sys/mount.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <libgen.h>
#include <errno.h>

int main(int argc, char **argv) {
  if (argc != 4 || (strcmp(argv[1], "install") && strcmp(argv[1], "swap"))) return 2;
  struct statfs a, b;
  struct stat st;
  if (lstat(argv[2], &st) || !S_ISDIR(st.st_mode) || statfs(argv[2], &a) ||
      statfs(dirname(strdup(argv[3])), &b) || strcmp(a.f_fstypename, "apfs") ||
      memcmp(&a.f_fsid, &b.f_fsid, sizeof(a.f_fsid))) return 3;
  if (!strcmp(argv[1],"install")) {
    if (renamex_np(argv[2], argv[3], RENAME_EXCL) == 0) return 0;
  } else if (!lstat(argv[3], &st) && S_ISDIR(st.st_mode) &&
      renameatx_np(AT_FDCWD, argv[2], AT_FDCWD, argv[3], RENAME_SWAP) == 0) return 0;
  perror("qbase atomic placement");
  return 1;
}
