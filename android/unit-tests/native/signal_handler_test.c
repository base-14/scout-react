/*
 * Host tests for the NDK signal handler's crash report writer. Builds the
 * handler's source into this file, runs the signal handler in a forked child
 * (which writes its report and then dies by the re-raised signal, as on a
 * device) and checks the report the parent finds on disk.
 *
 * Linux only (the handler uses Linux headers); needs gcc, a JDK's jni.h and
 * python3, to check that each report is valid JSON. Run with
 * `make test-android-ndk`.
 */
#include "../../src/main/cpp/scout_signal_handler.c"

#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>

static int g_failures = 0;
static char g_dir[] = "/tmp/scout-ndk-test-XXXXXX";

#define CHECK(cond, msg)                                   \
  do {                                                     \
    if (!(cond)) {                                         \
      fprintf(stderr, "  FAIL %s:%d %s\n", __FILE__, __LINE__, msg); \
      g_failures++;                                        \
    }                                                      \
  } while (0)

/* Runs the handler in a child and returns its report (malloc'd), or NULL. */
static char *crash_and_read_report(void) {
  pid_t pid = fork();
  if (pid == 0) {
    scout_signal_action(SIGSEGV, NULL, NULL);
    _exit(0); /* only if the re-raised signal did not end the child */
  }
  int status = 0;
  waitpid(pid, &status, 0);
  if (!WIFSIGNALED(status) || WTERMSIG(status) != SIGSEGV) {
    fprintf(stderr, "  child did not die by SIGSEGV\n");
  }
  char path[SCOUT_MAX_PATH];
  snprintf(path, sizeof(path), "%s/sig_%ld_%d.json", g_dir, (long)pid, SIGSEGV);
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  fseek(f, 0, SEEK_END);
  long n = ftell(f);
  fseek(f, 0, SEEK_SET);
  char *out = malloc((size_t)n + 1);
  size_t got = fread(out, 1, (size_t)n, f);
  out[got] = '\0';
  fclose(f);
  unlink(path);
  return out;
}

/* python3 exit status: 0 when the report is JSON and `check` holds for it (`r`). */
static int report_satisfies(const char *report, const char *check) {
  char path[SCOUT_MAX_PATH];
  snprintf(path, sizeof(path), "%s/report.json", g_dir);
  FILE *f = fopen(path, "wb");
  fputs(report, f);
  fclose(f);
  char cmd[2048];
  snprintf(cmd, sizeof(cmd),
           "python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); sys.exit(0 if (%s) else 1)' %s",
           check, path);
  int rc = system(cmd);
  unlink(path);
  return rc == 0;
}

static void test_writes_the_saved_user(void) {
  fprintf(stderr, "writes the saved user as crash.user_context\n");
  scout_set_user_context("{\"user.id\":\"trainer-1\",\"user.name\":\"Ash \\\"K\\\"\"}");
  char *r = crash_and_read_report();
  CHECK(r != NULL, "no report written");
  if (!r) return;
  CHECK(report_satisfies(r, "json.loads(r[\"crash.user_context\"]) == "
                            "{\"user.id\": \"trainer-1\", \"user.name\": \"Ash \\\"K\\\"\"}"),
        "crash.user_context is not the saved user");
  CHECK(report_satisfies(r, "r[\"crash.previous_session_id\"] == \"session-1\""),
        "session id missing");
  free(r);
}

static void test_no_saved_user(void) {
  fprintf(stderr, "writes no crash.user_context when none was saved\n");
  scout_set_user_context(NULL);
  char *r = crash_and_read_report();
  CHECK(r != NULL, "no report written");
  if (!r) return;
  CHECK(report_satisfies(r, "\"crash.user_context\" not in r"), "unexpected crash.user_context");
  free(r);
}

static void test_oversize_user_is_dropped(void) {
  fprintf(stderr, "drops a saved user too large to hold whole\n");
  scout_set_user_context("{\"user.id\":\"trainer-1\"}");
  static char big[SCOUT_MAX_USER_CONTEXT + 64];
  int pos = snprintf(big, sizeof(big), "{\"user.id\":\"trainer-2\",\"user.bio\":\"");
  while (pos < (int)sizeof(big) - 3) big[pos++] = 'x';
  big[pos++] = '"';
  big[pos++] = '}';
  big[pos] = '\0';
  scout_set_user_context(big);
  char *r = crash_and_read_report();
  CHECK(r != NULL, "no report written");
  if (!r) return;
  /* Never half a JSON object, and never the previous user. */
  CHECK(report_satisfies(r, "\"crash.user_context\" not in r"), "oversize user was written");
  free(r);
}

static void test_shorter_user_replaces_longer(void) {
  fprintf(stderr, "a shorter saved user fully replaces a longer one\n");
  scout_set_user_context("{\"user.id\":\"a-much-longer-trainer-id\",\"user.name\":\"Brock\"}");
  scout_set_user_context("{}");
  char *r = crash_and_read_report();
  CHECK(r != NULL, "no report written");
  if (!r) return;
  CHECK(report_satisfies(r, "json.loads(r[\"crash.user_context\"]) == {}"),
        "crash.user_context is not {}");
  free(r);
}

int main(void) {
  if (!mkdtemp(g_dir)) {
    perror("mkdtemp");
    return 2;
  }
  strncpy(g_crash_dir, g_dir, sizeof(g_crash_dir) - 1);
  strncpy(g_session_id, "session-1", sizeof(g_session_id) - 1);
  strncpy(g_session_started_at, "2026-12-01T10:00:00.000Z", sizeof(g_session_started_at) - 1);

  test_writes_the_saved_user();
  test_no_saved_user();
  test_oversize_user_is_dropped();
  test_shorter_user_replaces_longer();

  rmdir(g_dir);
  if (g_failures) {
    fprintf(stderr, "%d check(s) failed\n", g_failures);
    return 1;
  }
  fprintf(stderr, "all passed\n");
  return 0;
}
