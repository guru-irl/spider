#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <node_api.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#ifdef __linux__
#include <linux/fs.h>
#include <sys/syscall.h>
#endif

// Keep the native interface synchronous and limited to metadata and handles.
// Node writes the large ciphertext through the returned file descriptor.
static napi_value failure(napi_env env) {
  napi_throw_error(env, NULL, "Checked synced-folder operation refused");
  return NULL;
}

static int component(napi_env env, napi_value value, char name[256]) {
  size_t size, copied;
  return napi_get_value_string_utf8(env, value, NULL, 0, &size) == napi_ok &&
    size > 0 && size < 256 &&
    napi_get_value_string_utf8(env, value, name, 256, &copied) == napi_ok &&
    copied == size && strlen(name) == size && strchr(name, '/') == NULL &&
    strcmp(name, ".") != 0 && strcmp(name, "..") != 0;
}

static int arguments(napi_env env, napi_callback_info info, size_t count, napi_value *args, int *fd) {
  size_t length = count;
  int32_t descriptor;
  if (napi_get_cb_info(env, info, &length, args, NULL, NULL) != napi_ok || length != count ||
      napi_get_value_int32(env, args[0], &descriptor) != napi_ok || descriptor < 0) return 0;
  *fd = descriptor;
  return 1;
}

static napi_value descriptor(napi_env env, int fd) {
  napi_value result;
  if (fd < 0) return failure(env);
  if (napi_create_int32(env, fd, &result) == napi_ok) return result;
  close(fd);
  return failure(env);
}

static napi_value open_root(napi_env env, napi_callback_info info) {
  (void)info;
  return descriptor(env, open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
}

static napi_value open_directory(napi_env env, napi_callback_info info) {
  napi_value args[2];
  int fd;
  char name[256];
  if (!arguments(env, info, 2, args, &fd) || !component(env, args[1], name)) return failure(env);
  return descriptor(env, openat(fd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
}

static napi_value create_temp(napi_env env, napi_callback_info info) {
  napi_value args[2];
  int fd;
  char name[256];
  if (!arguments(env, info, 2, args, &fd) || !component(env, args[1], name)) return failure(env);
  return descriptor(env, openat(fd, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600));
}

// Include birth time so a recycled inode does not normally match a journal entry.
// Never accept a symlink, hard-linked leaf, unavailable identity, or foreign owner.
// Result: -1 unsafe/unavailable, 0 absent, 1 checked.
static int identity(int fd, const char *name, int directory, char result[160]) {
  uintmax_t uid, major_id, minor_id, inode, mode, links, nanos;
  intmax_t seconds;
#ifdef __APPLE__
  struct stat st;
  int rc = name ? fstatat(fd, name, &st, AT_SYMLINK_NOFOLLOW) : fstat(fd, &st);
  if (rc < 0) return name && errno == ENOENT ? 0 : -1;
  uid = st.st_uid; major_id = (uint32_t)st.st_dev; minor_id = 0;
  inode = st.st_ino; mode = st.st_mode; links = st.st_nlink;
  seconds = st.st_birthtimespec.tv_sec; nanos = st.st_birthtimespec.tv_nsec;
#elif defined(__linux__)
  // The Linux equivalent lets CI exercise the same anchored test contract.
  struct statx st;
  unsigned int required = STATX_TYPE | STATX_NLINK | STATX_UID | STATX_INO | STATX_BTIME;
  int rc = syscall(SYS_statx, fd, name ? name : "", AT_SYMLINK_NOFOLLOW | (name ? 0 : AT_EMPTY_PATH), required, &st);
  if (rc < 0) return name && errno == ENOENT ? 0 : -1;
  if ((st.stx_mask & required) != required) return -1;
  uid = st.stx_uid; major_id = st.stx_dev_major; minor_id = st.stx_dev_minor;
  inode = st.stx_ino; mode = st.stx_mode; links = st.stx_nlink;
  seconds = st.stx_btime.tv_sec; nanos = st.stx_btime.tv_nsec;
#else
#error Unsupported checked writer platform
#endif
  if (uid != geteuid() || seconds <= 0 || (directory ? !S_ISDIR(mode) : !S_ISREG(mode) || links != 1)) return -1;
  snprintf(result, 160, "%ju:%ju:%ju:%ju:%jd:%ju", uid, major_id, minor_id, inode, seconds, nanos);
  return 1;
}

static napi_value identity_value(napi_env env, int fd, const char *name, int directory) {
  char text[160];
  napi_value result;
  int checked = identity(fd, name, directory, text);
  if (checked < 0) return failure(env);
  if (!checked) return napi_get_null(env, &result) == napi_ok ? result : failure(env);
  return napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &result) == napi_ok ? result : failure(env);
}

static napi_value fd_identity(napi_env env, napi_callback_info info) {
  napi_value args[2];
  int fd;
  bool directory;
  if (!arguments(env, info, 2, args, &fd) || napi_get_value_bool(env, args[1], &directory) != napi_ok) return failure(env);
  return identity_value(env, fd, NULL, directory);
}

static napi_value leaf_identity(napi_env env, napi_callback_info info) {
  napi_value args[2];
  int fd;
  char name[256];
  if (!arguments(env, info, 2, args, &fd) || !component(env, args[1], name)) return failure(env);
  return identity_value(env, fd, name, 0);
}

static napi_value publish(napi_env env, napi_callback_info info) {
  napi_value args[3], result;
  int fd;
  char from[256], to[256];
  if (!arguments(env, info, 3, args, &fd) || !component(env, args[1], from) ||
      !component(env, args[2], to)) return failure(env);
#ifdef __APPLE__
  int rc = renameatx_np(fd, from, fd, to, RENAME_EXCL);
#else
  int rc = syscall(SYS_renameat2, fd, from, fd, to, RENAME_NOREPLACE);
#endif
  return rc == 0 && napi_get_undefined(env, &result) == napi_ok ? result : failure(env);
}

static napi_value unlink_owned(napi_env env, napi_callback_info info) {
  napi_value args[3], result;
  int fd;
  char name[256], expected[256], actual[160];
  if (!arguments(env, info, 3, args, &fd) || !component(env, args[1], name) ||
      !component(env, args[2], expected)) return failure(env);
  int checked = identity(fd, name, 0, actual);
  // No atomic compare-and-unlink syscall. This comparison rejects observed
  // replacements; unlinkat stays bound to this exact directory and basename.
  bool safe = checked == 0 || (checked == 1 && strcmp(actual, expected) == 0 && unlinkat(fd, name, 0) == 0);
  return napi_get_boolean(env, safe, &result) == napi_ok ? result : failure(env);
}

NAPI_MODULE_INIT() {
  const napi_property_descriptor methods[] = {
    {"openRoot", NULL, open_root, NULL, NULL, NULL, napi_default, NULL},
    {"openDirectory", NULL, open_directory, NULL, NULL, NULL, napi_default, NULL},
    {"createTemp", NULL, create_temp, NULL, NULL, NULL, napi_default, NULL},
    {"fdIdentity", NULL, fd_identity, NULL, NULL, NULL, napi_default, NULL},
    {"leafIdentity", NULL, leaf_identity, NULL, NULL, NULL, napi_default, NULL},
    {"publish", NULL, publish, NULL, NULL, NULL, napi_default, NULL},
    {"unlinkOwned", NULL, unlink_owned, NULL, NULL, NULL, napi_default, NULL},
  };
  return napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods) == napi_ok
    ? exports : failure(env);
}
