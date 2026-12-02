/*
 * aura-fs: one filesystem operation as the calling user (D115 Stage A).
 *
 * The Terminal filesystem API's only executor (plan terminal-fs-api-plan.md
 * §3.4): an UNPRIVILEGED static program (no setuid, no capability, G2). It is
 * started by an existing launcher as the session's user, in the session's own
 * environment:
 *   - the System Terminal context: `aura-term-launch run -- aura-fs`;
 *   - the jump context (Stage B): `aura-session-enter fs` after setns + drop.
 * It never runs as root on purpose: started as uid 0 it refuses.
 *
 *   stdin   one JSON request (core sessions/fsContracts.ts FsHelperRequest),
 *           at most 8 MiB
 *   stdout  one JSON line: {"ok":true,"value":…} or
 *           {"ok":false,"error":"<code>","message":"…"}; exit status 0
 *   exit 125  it could not answer (bad invocation, out of memory)
 *
 * Path rules: absolute, or `~`/`~/…` (this process's HOME, which the launcher
 * set from the account); no `..`, no NUL, at most 4096 bytes.
 *   - reads (list, stat, read) resolve with RESOLVE_NO_MAGICLINKS: ordinary
 *     symlinks are followed (the user's shell would too: same uid, same
 *     namespace), `/proc/<pid>/root`-style magic links never;
 *   - mutations resolve the PARENT with RESOLVE_NO_SYMLINKS|NO_MAGICLINKS,
 *     act through the parent dirfd (*at calls) and refuse a symlink as the
 *     final component (`is-symlink`);
 *   - read/write refuse FIFOs, sockets and devices (`not-regular`) before
 *     opening them for I/O, so nothing blocks or reaches a device.
 *   - nothing on a kernel pseudo-filesystem (procfs, sysfs, debugfs, cgroup,
 *     …) is reached by any op (`pseudo-filesystem`): decided by fstatfs of
 *     every opened path, so a symlinked directory or another mount of them
 *     is refused too (another process's /proc/<pid>/environ holds tokens).
 * Destructive requests carry `expect` (the facts the owner approved, from an
 * earlier `plan`); they are re-checked here, with the parent dirfd held,
 * right before acting (`stale` on any drift, plan §3.5 step 4d).
 * Revision: sha256 of the content for a regular file up to 64 MiB, else
 * size:mtime:ino. Concurrency control only, never authorization.
 * Recursive delete: an O_NOFOLLOW dirfd walk that never crosses a mount
 * (st_dev or mount id), unlinks links themselves, at most 100 000 entries,
 * after the tree digest matched the approved one.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/prctl.h>
#include <sys/statfs.h>
#include <linux/magic.h>
/* Not in every linux/magic.h. */
#ifndef CONFIGFS_MAGIC
#define CONFIGFS_MAGIC 0x62656570
#endif
#ifndef FUSECTL_MAGIC
#define FUSECTL_MAGIC 0x65735543
#endif
#ifndef MQUEUE_MAGIC
#define MQUEUE_MAGIC 0x19800202
#endif
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>
#include <dirent.h>
#include <ctype.h>
#include <time.h>

#ifndef SYS_openat2
#define SYS_openat2 437
#endif
#ifndef RESOLVE_NO_MAGICLINKS
#define RESOLVE_NO_MAGICLINKS 0x02
#endif
#ifndef RESOLVE_NO_SYMLINKS
#define RESOLVE_NO_SYMLINKS 0x04
#endif
#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE (1 << 0)
#endif
#ifndef STATX_MNT_ID
#define STATX_MNT_ID 0x00001000U
#endif

struct aura_open_how { uint64_t flags; uint64_t mode; uint64_t resolve; };

#define REQ_MAX      (8u << 20)
#define PATH_MAX_BYTES 4096
#define READ_MAX       (4u << 20)
#define WRITE_MAX      (4u << 20)
#define LIST_MAX       1000
#define REV_CONTENT_MAX (64ull << 20)
#define TREE_MAX       100000
#define TREE_DEPTH_MAX 256

/* ── output ─────────────────────────────────────────────────────────────── */

typedef struct { char *p; size_t n, cap; } buf_t;
static buf_t out;

static void oom(void) { fputs("aura-fs: out of memory\n", stderr); _exit(125); }
static void bput(buf_t *b, const char *s, size_t n) {
  if (b->n + n + 1 > b->cap) {
    size_t c = b->cap ? b->cap : 4096;
    while (c < b->n + n + 1) c *= 2;
    char *q = realloc(b->p, c);
    if (!q) oom();
    b->p = q; b->cap = c;
  }
  memcpy(b->p + b->n, s, n); b->n += n; b->p[b->n] = 0;
}
static void bstr(buf_t *b, const char *s) { bput(b, s, strlen(s)); }
static void bfmt(buf_t *b, const char *fmt, ...) {
  char tmp[256]; va_list ap; va_start(ap, fmt);
  int n = vsnprintf(tmp, sizeof tmp, fmt, ap); va_end(ap);
  if (n > 0) bput(b, tmp, (size_t)n < sizeof tmp ? (size_t)n : sizeof tmp - 1);
}

/* Length of the valid UTF-8 sequence at s (n bytes left), or 0. */
static size_t utf8_len(const unsigned char *s, size_t n) {
  if (s[0] < 0x80) return 1;
  size_t len; uint32_t cp;
  if ((s[0] & 0xE0) == 0xC0) { len = 2; cp = s[0] & 0x1F; }
  else if ((s[0] & 0xF0) == 0xE0) { len = 3; cp = s[0] & 0x0F; }
  else if ((s[0] & 0xF8) == 0xF0) { len = 4; cp = s[0] & 0x07; }
  else return 0;
  if (len > n) return 0;
  for (size_t i = 1; i < len; i++) { if ((s[i] & 0xC0) != 0x80) return 0; cp = (cp << 6) | (s[i] & 0x3F); }
  if ((len == 2 && cp < 0x80) || (len == 3 && cp < 0x800) || (len == 4 && (cp < 0x10000 || cp > 0x10FFFF))) return 0;
  if (cp >= 0xD800 && cp <= 0xDFFF) return 0;
  return len;
}

/* A JSON string. Invalid UTF-8 becomes U+FFFD (*lossy set). */
static void bjson(buf_t *b, const char *s, size_t n, int *lossy) {
  bput(b, "\"", 1);
  const unsigned char *u = (const unsigned char *)s;
  for (size_t i = 0; i < n;) {
    unsigned char c = u[i];
    if (c == '"' || c == '\\') { char e[2] = { '\\', (char)c }; bput(b, e, 2); i++; }
    else if (c < 0x20) {
      if (c == '\n') bstr(b, "\\n"); else if (c == '\t') bstr(b, "\\t"); else if (c == '\r') bstr(b, "\\r");
      else bfmt(b, "\\u%04x", c);
      i++;
    } else if (c < 0x80) { bput(b, (const char *)&u[i], 1); i++; }
    else {
      size_t l = utf8_len(u + i, n - i);
      if (l) { bput(b, (const char *)&u[i], l); i += l; }
      else { bstr(b, "\\ufffd"); if (lossy) *lossy = 1; i++; }
    }
  }
  bput(b, "\"", 1);
}
static void bjs(buf_t *b, const char *s) { bjson(b, s, strlen(s), NULL); }

static void emit(void) {
  bput(&out, "\n", 1);
  size_t off = 0;
  while (off < out.n) {
    ssize_t w = write(1, out.p + off, out.n - off);
    if (w < 0) { if (errno == EINTR) continue; _exit(125); }
    off += (size_t)w;
  }
  _exit(0);
}

static void fail_code(const char *code, const char *msg) {
  out.n = 0;
  bstr(&out, "{\"ok\":false,\"error\":"); bjs(&out, code);
  if (msg) { bstr(&out, ",\"message\":"); bjs(&out, msg); }
  bstr(&out, "}");
  emit();
}

static const char *errno_code(int e) {
  switch (e) {
    case ENOENT: return "not-found";
    case EACCES: case EPERM: return "permission-denied";
    case EROFS: return "read-only";
    case EEXIST: return "exists";
    case ENOTEMPTY: return "not-empty";
    case EISDIR: return "is-directory";
    case ENOTDIR: return "not-directory";
    case ELOOP: return "is-symlink";
    case EXDEV: return "cross-device";
    case ENOSPC: return "no-space";
    case EDQUOT: return "quota-exceeded";
    case ENAMETOOLONG: return "invalid-path";
    case ENOSYS: return "kernel-feature";
    case EFBIG: return "too-large";
    case EBUSY: return "mount-point";
    case EINVAL: return "invalid-input";
    default: return "io-error";
  }
}
static void fail_errno(int e, const char *what) {
  char msg[512];
  snprintf(msg, sizeof msg, "%s: %s", what, strerror(e));
  fail_code(errno_code(e), msg);
}

/* ── JSON input ─────────────────────────────────────────────────────────── */

typedef enum { J_NULL, J_BOOL, J_NUM, J_STR, J_ARR, J_OBJ } jt_t;
typedef struct jv {
  jt_t t;
  int b; double num; int integral; long long ival;
  char *s; size_t sn;
  struct jv **items; char **keys; size_t *keyn; size_t len;
} jv;

static const char *jp, *je;
static int jdepth;

static void jbad(void) { fail_code("invalid-input", "the request is not valid JSON"); }
static void jws(void) { while (jp < je && (*jp == ' ' || *jp == '\t' || *jp == '\n' || *jp == '\r')) jp++; }
static jv *jnew(jt_t t) { jv *v = calloc(1, sizeof *v); if (!v) oom(); v->t = t; return v; }

static int hexv(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}
static void jstr(char **s, size_t *sn) {
  jp++; /* opening quote */
  buf_t b = {0};
  bput(&b, "", 0);
  while (jp < je && *jp != '"') {
    unsigned char c = (unsigned char)*jp;
    if (c < 0x20) jbad();
    if (c != '\\') { bput(&b, jp, 1); jp++; continue; }
    jp++;
    if (jp >= je) jbad();
    char e = *jp++;
    switch (e) {
      case '"': bput(&b, "\"", 1); break; case '\\': bput(&b, "\\", 1); break; case '/': bput(&b, "/", 1); break;
      case 'b': bput(&b, "\b", 1); break; case 'f': bput(&b, "\f", 1); break; case 'n': bput(&b, "\n", 1); break;
      case 'r': bput(&b, "\r", 1); break; case 't': bput(&b, "\t", 1); break;
      case 'u': {
        uint32_t cp = 0;
        for (int i = 0; i < 4; i++) { if (jp >= je || hexv(*jp) < 0) jbad(); cp = cp * 16 + (uint32_t)hexv(*jp++); }
        if (cp >= 0xD800 && cp <= 0xDBFF) {
          if (je - jp < 6 || jp[0] != '\\' || jp[1] != 'u') jbad();
          jp += 2; uint32_t lo = 0;
          for (int i = 0; i < 4; i++) { if (hexv(*jp) < 0) jbad(); lo = lo * 16 + (uint32_t)hexv(*jp++); }
          if (lo < 0xDC00 || lo > 0xDFFF) jbad();
          cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
        } else if (cp >= 0xDC00 && cp <= 0xDFFF) jbad();
        char u[4]; size_t n;
        if (cp < 0x80) { u[0] = (char)cp; n = 1; }
        else if (cp < 0x800) { u[0] = (char)(0xC0 | (cp >> 6)); u[1] = (char)(0x80 | (cp & 0x3F)); n = 2; }
        else if (cp < 0x10000) { u[0] = (char)(0xE0 | (cp >> 12)); u[1] = (char)(0x80 | ((cp >> 6) & 0x3F)); u[2] = (char)(0x80 | (cp & 0x3F)); n = 3; }
        else { u[0] = (char)(0xF0 | (cp >> 18)); u[1] = (char)(0x80 | ((cp >> 12) & 0x3F)); u[2] = (char)(0x80 | ((cp >> 6) & 0x3F)); u[3] = (char)(0x80 | (cp & 0x3F)); n = 4; }
        bput(&b, u, n);
        break;
      }
      default: jbad();
    }
  }
  if (jp >= je) jbad();
  jp++;
  *s = b.p; *sn = b.n;
}

static jv *jval(void) {
  jws();
  if (jp >= je) jbad();
  if (++jdepth > 32) jbad();
  jv *v;
  char c = *jp;
  if (c == '{') {
    v = jnew(J_OBJ); jp++; jws();
    if (jp < je && *jp == '}') { jp++; jdepth--; return v; }
    for (;;) {
      jws();
      if (jp >= je || *jp != '"') jbad();
      char *k; size_t kn; jstr(&k, &kn);
      jws(); if (jp >= je || *jp != ':') jbad(); jp++;
      jv *x = jval();
      v->items = realloc(v->items, (v->len + 1) * sizeof *v->items);
      v->keys = realloc(v->keys, (v->len + 1) * sizeof *v->keys);
      v->keyn = realloc(v->keyn, (v->len + 1) * sizeof *v->keyn);
      if (!v->items || !v->keys || !v->keyn) oom();
      v->items[v->len] = x; v->keys[v->len] = k; v->keyn[v->len] = kn; v->len++;
      jws();
      if (jp < je && *jp == ',') { jp++; continue; }
      if (jp < je && *jp == '}') { jp++; break; }
      jbad();
    }
  } else if (c == '[') {
    v = jnew(J_ARR); jp++; jws();
    if (jp < je && *jp == ']') { jp++; jdepth--; return v; }
    for (;;) {
      jv *x = jval();
      v->items = realloc(v->items, (v->len + 1) * sizeof *v->items);
      if (!v->items) oom();
      v->items[v->len++] = x;
      jws();
      if (jp < je && *jp == ',') { jp++; continue; }
      if (jp < je && *jp == ']') { jp++; break; }
      jbad();
    }
  } else if (c == '"') { v = jnew(J_STR); jstr(&v->s, &v->sn); }
  else if (je - jp >= 4 && !memcmp(jp, "true", 4)) { v = jnew(J_BOOL); v->b = 1; jp += 4; }
  else if (je - jp >= 5 && !memcmp(jp, "false", 5)) { v = jnew(J_BOOL); jp += 5; }
  else if (je - jp >= 4 && !memcmp(jp, "null", 4)) { v = jnew(J_NULL); jp += 4; }
  else if (c == '-' || (c >= '0' && c <= '9')) {
    char tmp[64]; size_t n = 0;
    while (jp < je && n < sizeof tmp - 1 && strchr("+-0123456789.eE", *jp)) tmp[n++] = *jp++;
    tmp[n] = 0;
    char *end; errno = 0;
    v = jnew(J_NUM);
    v->num = strtod(tmp, &end);
    if (*end || errno) jbad();
    if (!strpbrk(tmp, ".eE")) { errno = 0; v->ival = strtoll(tmp, &end, 10); v->integral = !*end && !errno; }
  } else jbad();
  jdepth--;
  return v;
}

static jv *jget(const jv *o, const char *k) {
  if (!o || o->t != J_OBJ) return NULL;
  for (size_t i = 0; i < o->len; i++) if (strlen(k) == o->keyn[i] && !memcmp(o->keys[i], k, o->keyn[i])) return o->items[i];
  return NULL;
}
static const char *jgets(const jv *o, const char *k) {
  jv *v = jget(o, k);
  if (!v) return NULL;
  if (v->t != J_STR || memchr(v->s, 0, v->sn)) fail_code("invalid-input", k);
  return v->s;
}
static int jgetb(const jv *o, const char *k) {
  jv *v = jget(o, k);
  if (!v) return 0;
  if (v->t != J_BOOL) fail_code("invalid-input", k);
  return v->b;
}
/* A non-negative integer field, or def when absent. */
static long long jgetn(const jv *o, const char *k, long long def) {
  jv *v = jget(o, k);
  if (!v) return def;
  if (v->t != J_NUM || !v->integral || v->ival < 0) fail_code("invalid-input", k);
  return v->ival;
}

/* ── sha256 ─────────────────────────────────────────────────────────────── */

typedef struct { uint32_t h[8]; uint64_t len; unsigned char buf[64]; size_t n; } sha_t;
static const uint32_t K[64] = {
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,
  0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,
  0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,
  0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2 };
#define ROR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))
static void sha_block(sha_t *s, const unsigned char *p) {
  uint32_t w[64], a, b, c, d, e, f, g, h;
  for (int i = 0; i < 16; i++) w[i] = (uint32_t)p[4*i] << 24 | (uint32_t)p[4*i+1] << 16 | (uint32_t)p[4*i+2] << 8 | p[4*i+3];
  for (int i = 16; i < 64; i++) {
    uint32_t s0 = ROR(w[i-15], 7) ^ ROR(w[i-15], 18) ^ (w[i-15] >> 3), s1 = ROR(w[i-2], 17) ^ ROR(w[i-2], 19) ^ (w[i-2] >> 10);
    w[i] = w[i-16] + s0 + w[i-7] + s1;
  }
  a = s->h[0]; b = s->h[1]; c = s->h[2]; d = s->h[3]; e = s->h[4]; f = s->h[5]; g = s->h[6]; h = s->h[7];
  for (int i = 0; i < 64; i++) {
    uint32_t t1 = h + (ROR(e, 6) ^ ROR(e, 11) ^ ROR(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i];
    uint32_t t2 = (ROR(a, 2) ^ ROR(a, 13) ^ ROR(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
    h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
  }
  s->h[0] += a; s->h[1] += b; s->h[2] += c; s->h[3] += d; s->h[4] += e; s->h[5] += f; s->h[6] += g; s->h[7] += h;
}
static void sha_init(sha_t *s) {
  static const uint32_t iv[8] = { 0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19 };
  memcpy(s->h, iv, sizeof iv); s->len = 0; s->n = 0;
}
static void sha_add(sha_t *s, const void *data, size_t n) {
  const unsigned char *p = data;
  s->len += n;
  while (n) {
    size_t k = 64 - s->n < n ? 64 - s->n : n;
    memcpy(s->buf + s->n, p, k); s->n += k; p += k; n -= k;
    if (s->n == 64) { sha_block(s, s->buf); s->n = 0; }
  }
}
static void sha_hex(sha_t *s, char hex[65]) {
  uint64_t bits = s->len * 8;
  unsigned char pad = 0x80, z = 0;
  sha_add(s, &pad, 1);
  while (s->n != 56) sha_add(s, &z, 1);
  unsigned char L[8];
  for (int i = 0; i < 8; i++) L[i] = (unsigned char)(bits >> (56 - 8 * i));
  sha_add(s, L, 8);
  for (int i = 0; i < 8; i++) snprintf(hex + 8 * i, 9, "%08x", s->h[i]);
}

/* ── base64 ─────────────────────────────────────────────────────────────── */

static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
static void b64enc(buf_t *b, const unsigned char *p, size_t n) {
  char q[4];
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = (uint32_t)p[i] << 16 | (i + 1 < n ? (uint32_t)p[i+1] << 8 : 0) | (i + 2 < n ? p[i+2] : 0);
    q[0] = B64[v >> 18]; q[1] = B64[(v >> 12) & 63];
    q[2] = i + 1 < n ? B64[(v >> 6) & 63] : '='; q[3] = i + 2 < n ? B64[v & 63] : '=';
    bput(b, q, 4);
  }
}
static int b64val(char c) { const char *x = c ? strchr(B64, c) : NULL; return x ? (int)(x - B64) : -1; }
/* Decoded into a new buffer; -1 when invalid. */
static long b64dec(const char *s, size_t n, unsigned char **outp) {
  if (n % 4) return -1;
  unsigned char *o = malloc(n / 4 * 3 + 1);
  if (!o) oom();
  size_t k = 0;
  for (size_t i = 0; i < n; i += 4) {
    int a = b64val(s[i]), b = b64val(s[i+1]);
    int c = s[i+2] == '=' ? -2 : b64val(s[i+2]), d = s[i+3] == '=' ? -2 : b64val(s[i+3]);
    if (a < 0 || b < 0 || c == -1 || d == -1 || (c == -2 && d != -2) || ((c == -2 || d == -2) && i + 4 != n)) { free(o); return -1; }
    uint32_t v = (uint32_t)a << 18 | (uint32_t)b << 12 | (uint32_t)(c < 0 ? 0 : c) << 6 | (uint32_t)(d < 0 ? 0 : d);
    o[k++] = (unsigned char)(v >> 16);
    if (c >= 0) o[k++] = (unsigned char)(v >> 8);
    if (d >= 0) o[k++] = (unsigned char)v;
  }
  *outp = o;
  return (long)k;
}

/* ── paths and resolution ───────────────────────────────────────────────── */

static int openat2_ok = 1;

/*
 * Kernel pseudo-filesystems are never reached (security review H1): procfs exposes other processes' environ (the
 * Terminal's tokens and injected secrets) as readable "regular" files, sysfs/debugfs/… kernel state. Decided by the
 * filesystem type of what was OPENED (fstatfs), not by the path: a symlinked directory, a bind or another mount
 * point of these leads to the same refusal. Every path open goes through o2, so every op is covered.
 */
static int pseudo_fs(int fd) {
  struct statfs sf;
  if (fstatfs(fd, &sf) < 0) return 1; /* unknown: refuse */
  switch ((unsigned long)sf.f_type) {
    case PROC_SUPER_MAGIC: case SYSFS_MAGIC: case DEBUGFS_MAGIC: case TRACEFS_MAGIC: case SECURITYFS_MAGIC:
    case CGROUP_SUPER_MAGIC: case CGROUP2_SUPER_MAGIC: case BPF_FS_MAGIC: case PSTOREFS_MAGIC: case EFIVARFS_MAGIC:
    case DEVPTS_SUPER_MAGIC: case BINFMTFS_MAGIC: case CONFIGFS_MAGIC: case FUSECTL_MAGIC: case MQUEUE_MAGIC:
    case SELINUX_MAGIC: case SMACK_MAGIC: case NSFS_MAGIC: case PIPEFS_MAGIC: case SOCKFS_MAGIC: case ANON_INODE_FS_MAGIC:
      return 1;
    default:
      return 0;
  }
}

static int o2(int dirfd, const char *p, uint64_t flags, uint64_t mode, uint64_t resolve) {
  struct aura_open_how how = { flags | O_CLOEXEC, mode, resolve };
  long r = syscall(SYS_openat2, dirfd, p, &how, sizeof how);
  if (r < 0 && errno == ENOSYS) { openat2_ok = 0; fail_code("kernel-feature", "this kernel has no openat2 (Linux 5.6+): the filesystem API refuses rather than resolve paths less safely"); }
  if (r >= 0 && pseudo_fs((int)r)) { close((int)r); fail_code("pseudo-filesystem", "kernel pseudo-filesystems (/proc, /sys, …) are not reached through the filesystem API"); }
  return (int)r;
}

/* The request's path, `~` expanded, checked again (absolute, no "..", no empty component). */
static char *expand_path(const char *raw, const char *field) {
  char msg[160];
  snprintf(msg, sizeof msg, "%s must be an absolute path or ~/..., without \"..\"", field);
  if (!raw || !*raw) fail_code("missing-input", msg);
  buf_t b = {0};
  if (raw[0] == '~' && (raw[1] == 0 || raw[1] == '/')) {
    const char *home = getenv("HOME");
    if (!home || home[0] != '/') fail_code("invalid-path", "this session has no absolute HOME to expand ~");
    bstr(&b, home); bstr(&b, raw + 1);
  } else if (raw[0] == '/') bstr(&b, raw);
  else fail_code("invalid-path", msg);
  if (b.n > PATH_MAX_BYTES) fail_code("invalid-path", "the path is longer than 4096 bytes");
  /* normalise: drop "." and empty components; refuse ".." */
  buf_t n = {0};
  const char *p = b.p;
  while (*p) {
    while (*p == '/') p++;
    const char *s = p;
    while (*p && *p != '/') p++;
    size_t l = (size_t)(p - s);
    if (!l || (l == 1 && s[0] == '.')) continue;
    if (l == 2 && s[0] == '.' && s[1] == '.') fail_code("invalid-path", msg);
    bput(&n, "/", 1); bput(&n, s, l);
  }
  if (!n.n) bstr(&n, "/");
  free(b.p);
  return n.p;
}

/* Split "/a/b/c" into parent "/a/b" and name "c". */
static void split(const char *path, char **parent, const char **name) {
  const char *slash = strrchr(path, '/');
  if (!slash || !slash[1]) fail_code("invalid-path", "the root directory can't be changed");
  size_t pl = (size_t)(slash - path);
  char *pp = malloc(pl + 2);
  if (!pp) oom();
  if (!pl) strcpy(pp, "/"); else { memcpy(pp, path, pl); pp[pl] = 0; }
  *parent = pp; *name = slash + 1;
}

/* The parent directory of a mutation: no symlink anywhere, no magic link. */
static int open_parent(const char *parent) {
  int fd = o2(AT_FDCWD, parent, O_PATH | O_DIRECTORY, 0, RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS);
  if (fd < 0) {
    if (errno == ELOOP) fail_code("is-symlink", "the parent path contains a symbolic link; name the real path");
    fail_errno(errno, parent);
  }
  return fd;
}

static int xstatx(int dirfd, const char *name, int flags, struct statx *sx) {
  return statx(dirfd, name, flags | AT_STATX_SYNC_AS_STAT, STATX_BASIC_STATS | STATX_MNT_ID, sx);
}
static unsigned long long devof(const struct statx *sx) { return makedev(sx->stx_dev_major, sx->stx_dev_minor); }
static const char *typeof_mode(unsigned m) {
  return S_ISREG(m) ? "file" : S_ISDIR(m) ? "dir" : S_ISLNK(m) ? "symlink" : "other";
}
static unsigned long long mtime_ns(const struct statx *sx) {
  return (unsigned long long)sx->stx_mtime.tv_sec * 1000000000ull + sx->stx_mtime.tv_nsec;
}

/* Reopen an O_PATH fd of a REGULAR file for reading (never a device or FIFO). */
static int reopen_read(int pathfd, const struct statx *sx) {
  if (!S_ISREG(sx->stx_mode)) fail_code(S_ISDIR(sx->stx_mode) ? "is-directory" : "not-regular", "not a regular file");
  char proc[64];
  snprintf(proc, sizeof proc, "/proc/self/fd/%d", pathfd);
  int fd = open(proc, O_RDONLY | O_NOCTTY | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) fail_errno(errno, "open for reading");
  struct statx again;
  if (xstatx(fd, "", AT_EMPTY_PATH, &again) || again.stx_ino != sx->stx_ino || devof(&again) != devof(sx)) fail_code("stale", "the file changed while it was opened");
  return fd;
}

/* The revision of an open regular file (§3.2). */
static void rev_of(int fd, const struct statx *sx, char rev[96]) {
  if (sx->stx_size > REV_CONTENT_MAX) {
    snprintf(rev, 96, "meta:%llu:%llu:%llu", (unsigned long long)sx->stx_size, mtime_ns(sx), (unsigned long long)sx->stx_ino);
    return;
  }
  sha_t s; sha_init(&s);
  static unsigned char chunk[1 << 16];
  off_t off = 0;
  for (;;) {
    ssize_t r = pread(fd, chunk, sizeof chunk, off);
    if (r < 0) { if (errno == EINTR) continue; fail_errno(errno, "read"); }
    if (!r) break;
    /* Review F5: never more than REV_CONTENT_MAX bytes, whatever stx_size said (a growing file, size-0 special
     * files): past it the revision is the metadata one. */
    if ((unsigned long long)off + (unsigned long long)r > REV_CONTENT_MAX) {
      snprintf(rev, 96, "meta:%llu:%llu:%llu", (unsigned long long)sx->stx_size, mtime_ns(sx), (unsigned long long)sx->stx_ino);
      return;
    }
    sha_add(&s, chunk, (size_t)r); off += r;
  }
  char hex[65]; sha_hex(&s, hex);
  snprintf(rev, 96, "sha256:%s", hex);
}
static void rev_of_mem(const unsigned char *p, size_t n, char rev[96]) {
  sha_t s; sha_init(&s); sha_add(&s, p, n);
  char hex[65]; sha_hex(&s, hex);
  snprintf(rev, 96, "sha256:%s", hex);
}

/* ── facts (what a plan reports and an approval binds) ──────────────────── */

typedef struct {
  int present;
  char type[8];
  unsigned long long dev, ino, pdev, pino;
  char rev[96];
  char digest[80];
  long long entries, bytes;
  unsigned mode;
  int has_rev, has_tree;
} facts_t;

typedef struct { sha_t sha; long long entries, bytes; int depth; unsigned long long rootdev; uint64_t rootmnt; int del; } walk_t;

static int cmpstr(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

/* Sorted names of a directory fd (without . and ..). */
static char **dir_names(int dfd, size_t *count) {
  int fd = dup(dfd);
  if (fd < 0) fail_errno(errno, "dup");
  DIR *d = fdopendir(fd);
  if (!d) fail_errno(errno, "opendir");
  rewinddir(d);
  size_t n = 0, cap = 64;
  char **v = malloc(cap * sizeof *v);
  if (!v) oom();
  struct dirent *e;
  errno = 0;
  while ((e = readdir(d))) {
    if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
    if (n == cap) { cap *= 2; v = realloc(v, cap * sizeof *v); if (!v) oom(); }
    if (!(v[n++] = strdup(e->d_name))) oom();
    if (n > 4 * TREE_MAX) break;
  }
  if (errno) fail_errno(errno, "readdir");
  closedir(d);
  qsort(v, n, sizeof *v, cmpstr);
  *count = n;
  return v;
}

/* Walk a directory tree: digest it, or (del) remove it bottom-up. Never crosses a mount. */
static void walk(int dfd, const char *rel, walk_t *w) {
  if (++w->depth > TREE_DEPTH_MAX) fail_code("too-many-entries", "the tree is nested too deeply");
  size_t n; char **names = dir_names(dfd, &n);
  for (size_t i = 0; i < n; i++) {
    struct statx sx;
    if (xstatx(dfd, names[i], AT_SYMLINK_NOFOLLOW, &sx)) fail_errno(errno, names[i]);
    if (devof(&sx) != w->rootdev || ((sx.stx_mask & STATX_MNT_ID) && sx.stx_mnt_id != w->rootmnt)) {
      fail_code("mount-point", "the tree contains a mount point; it is never crossed");
    }
    if (++w->entries > TREE_MAX) fail_code("too-many-entries", "more than 100000 entries");
    if (S_ISREG(sx.stx_mode)) w->bytes += (long long)sx.stx_size;
    if (!w->del) {
      buf_t rec = {0};
      bstr(&rec, rel); bput(&rec, "/", 1); bstr(&rec, names[i]);
      bfmt(&rec, "%c%s:%llu:%llu:%llu:%o:%u", 0, typeof_mode(sx.stx_mode), (unsigned long long)sx.stx_size, mtime_ns(&sx),
           (unsigned long long)sx.stx_ino, sx.stx_mode & 07777, sx.stx_uid);
      sha_add(&w->sha, rec.p, rec.n + 1);
      free(rec.p);
    }
    if (S_ISDIR(sx.stx_mode)) {
      int cfd = openat(dfd, names[i], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      if (cfd < 0) fail_errno(errno, names[i]);
      buf_t r = {0}; bstr(&r, rel); bput(&r, "/", 1); bstr(&r, names[i]);
      walk(cfd, r.p, w);
      free(r.p);
      close(cfd);
      if (w->del && unlinkat(dfd, names[i], AT_REMOVEDIR)) fail_errno(errno, names[i]);
    } else if (w->del && unlinkat(dfd, names[i], 0)) fail_errno(errno, names[i]);
    free(names[i]);
  }
  free(names);
  w->depth--;
}

/* The facts of `name` in `pfd`; `deep`: a content revision for a file, the tree digest for a directory. */
static void facts_of(int pfd, const char *name, int deep, facts_t *f) {
  memset(f, 0, sizeof *f);
  struct statx px, sx;
  if (xstatx(pfd, "", AT_EMPTY_PATH, &px)) fail_errno(errno, "parent");
  f->pdev = devof(&px); f->pino = px.stx_ino;
  if (xstatx(pfd, name, AT_SYMLINK_NOFOLLOW, &sx)) {
    if (errno == ENOENT) return;
    fail_errno(errno, name);
  }
  f->present = 1;
  snprintf(f->type, sizeof f->type, "%s", typeof_mode(sx.stx_mode));
  f->dev = devof(&sx); f->ino = sx.stx_ino; f->mode = sx.stx_mode;
  if (!deep) return;
  if (S_ISREG(sx.stx_mode)) {
    int fd = openat(pfd, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY | O_CLOEXEC);
    if (fd < 0) fail_errno(errno, name);
    if (pseudo_fs(fd)) { close(fd); fail_code("pseudo-filesystem", "kernel pseudo-filesystems (/proc, /sys, …) are not reached through the filesystem API"); }
    struct statx again;
    if (xstatx(fd, "", AT_EMPTY_PATH, &again) || again.stx_ino != sx.stx_ino) fail_code("stale", "the file changed while it was read");
    rev_of(fd, &again, f->rev); f->has_rev = 1;
    f->bytes = (long long)again.stx_size;   /* shown in the dialog (review F4); the rev binds the content */
    close(fd);
  } else if (S_ISDIR(sx.stx_mode)) {
    if ((sx.stx_mask & STATX_MNT_ID) && (px.stx_mask & STATX_MNT_ID) && sx.stx_mnt_id != px.stx_mnt_id) {
      fail_code("mount-point", "the directory is a mount point");
    }
    int dfd = openat(pfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (dfd < 0) fail_errno(errno, name);
    walk_t w; memset(&w, 0, sizeof w); sha_init(&w.sha);
    w.rootdev = devof(&sx); w.rootmnt = sx.stx_mnt_id;
    walk(dfd, "", &w);
    close(dfd);
    char hex[65]; sha_hex(&w.sha, hex);
    snprintf(f->digest, sizeof f->digest, "sha256:%s", hex);
    f->entries = w.entries; f->bytes = w.bytes; f->has_tree = 1;
  }
}

static void put_facts(buf_t *b, const char *path, const facts_t *f) {
  bstr(b, "{\"path\":"); bjs(b, path);
  bfmt(b, ",\"type\":\"%s\",\"dev\":\"%llu\",\"ino\":\"%llu\",\"parentDev\":\"%llu\",\"parentIno\":\"%llu\"",
       f->type, f->dev, f->ino, f->pdev, f->pino);
  if (f->has_rev) { bstr(b, ",\"rev\":"); bjs(b, f->rev); bfmt(b, ",\"bytes\":%lld", f->bytes); }
  if (f->has_tree) { bstr(b, ",\"treeDigest\":"); bjs(b, f->digest); bfmt(b, ",\"entries\":%lld,\"bytes\":%lld", f->entries, f->bytes); }
  bstr(b, "}");
}

/* Whether the current facts equal the approved ones (an `expect` object). */
static int facts_match(const jv *e, const char *path, const facts_t *f) {
  if (!e || e->t != J_OBJ || !f->present) return 0;
  char tmp[48];
  const char *v;
  if (!(v = jgets(e, "path")) || strcmp(v, path)) return 0;
  if (!(v = jgets(e, "type")) || strcmp(v, f->type)) return 0;
  snprintf(tmp, sizeof tmp, "%llu", f->dev);  if (!(v = jgets(e, "dev")) || strcmp(v, tmp)) return 0;
  snprintf(tmp, sizeof tmp, "%llu", f->ino);  if (!(v = jgets(e, "ino")) || strcmp(v, tmp)) return 0;
  snprintf(tmp, sizeof tmp, "%llu", f->pdev); if (!(v = jgets(e, "parentDev")) || strcmp(v, tmp)) return 0;
  snprintf(tmp, sizeof tmp, "%llu", f->pino); if (!(v = jgets(e, "parentIno")) || strcmp(v, tmp)) return 0;
  const char *rev = jgets(e, "rev"), *dig = jgets(e, "treeDigest");
  if (f->has_rev ? (!rev || strcmp(rev, f->rev)) : rev != NULL) return 0;
  if (f->has_tree ? (!dig || strcmp(dig, f->digest)) : dig != NULL) return 0;
  return 1;
}

/* ── ops ────────────────────────────────────────────────────────────────── */

static void begin_ok(void) { out.n = 0; bstr(&out, "{\"ok\":true,\"value\":"); }
static void end_ok(void) { bstr(&out, "}"); emit(); }

static void put_stat(buf_t *b, const struct statx *sx) {
  bfmt(b, "\"type\":\"%s\",\"size\":%llu,\"mode\":%u,\"uid\":%u,\"gid\":%u,\"mtimeNs\":\"%llu\"",
       typeof_mode(sx->stx_mode), (unsigned long long)sx->stx_size, sx->stx_mode & 07777, sx->stx_uid, sx->stx_gid, mtime_ns(sx));
}

static void op_stat(const jv *req) {
  char *path = expand_path(jgets(req, "path"), "path");
  int follow = jgetb(req, "follow");
  int fd = o2(AT_FDCWD, path, O_PATH | (follow ? 0 : O_NOFOLLOW), 0, RESOLVE_NO_MAGICLINKS);
  if (fd < 0) fail_errno(errno, path);
  struct statx sx;
  if (xstatx(fd, "", AT_EMPTY_PATH, &sx)) fail_errno(errno, path);
  char rev[96] = "";
  if (S_ISREG(sx.stx_mode)) { int r = reopen_read(fd, &sx); rev_of(r, &sx, rev); close(r); }
  begin_ok();
  bstr(&out, "{\"path\":"); bjs(&out, path); bstr(&out, ",");
  put_stat(&out, &sx);
  bfmt(&out, ",\"dev\":\"%llu\",\"ino\":\"%llu\",\"nlink\":%u", devof(&sx), (unsigned long long)sx.stx_ino, sx.stx_nlink);
  if (*rev) { bstr(&out, ",\"rev\":"); bjs(&out, rev); }
  if (S_ISLNK(sx.stx_mode)) {
    char t[PATH_MAX]; ssize_t l = readlinkat(fd, "", t, sizeof t);
    if (l >= 0) { bstr(&out, ",\"target\":"); bjson(&out, t, (size_t)l, NULL); }
  }
  bstr(&out, "}");
  end_ok();
}

static void op_list(const jv *req) {
  char *path = expand_path(jgets(req, "path"), "path");
  long long limit = jgetn(req, "limit", LIST_MAX);
  if (limit < 1 || limit > LIST_MAX) fail_code("invalid-input", "limit must be 1-1000");
  const char *cursor = jgets(req, "cursor");
  int dfd = o2(AT_FDCWD, path, O_RDONLY | O_DIRECTORY, 0, RESOLVE_NO_MAGICLINKS);
  if (dfd < 0) fail_errno(errno, path);
  size_t n; char **names = dir_names(dfd, &n);
  begin_ok();
  bstr(&out, "{\"path\":"); bjs(&out, path); bstr(&out, ",\"entries\":[");
  long long shown = 0; size_t i = 0;
  if (cursor) while (i < n && strcmp(names[i], cursor) <= 0) i++;
  for (; i < n && shown < limit; i++) {
    struct statx sx;
    if (xstatx(dfd, names[i], AT_SYMLINK_NOFOLLOW, &sx)) continue; /* gone meanwhile */
    if (shown++) bstr(&out, ",");
    int lossy = 0;
    bstr(&out, "{\"name\":"); bjson(&out, names[i], strlen(names[i]), &lossy); bstr(&out, ",");
    put_stat(&out, &sx);
    if (S_ISLNK(sx.stx_mode)) {
      char t[PATH_MAX]; ssize_t l = readlinkat(dfd, names[i], t, sizeof t);
      if (l >= 0) { bstr(&out, ",\"target\":"); bjson(&out, t, (size_t)l, &lossy); }
    }
    if (lossy) bstr(&out, ",\"lossy\":true");
    bstr(&out, "}");
  }
  bstr(&out, "]");
  if (i < n && shown) { bstr(&out, ",\"next\":"); int l = 0; bjson(&out, names[i - 1], strlen(names[i - 1]), &l); }
  bfmt(&out, ",\"total\":%zu}", n);
  end_ok();
}

static void op_read(const jv *req) {
  char *path = expand_path(jgets(req, "path"), "path");
  long long offset = jgetn(req, "offset", 0), length = jgetn(req, "length", READ_MAX);
  if (length > READ_MAX) fail_code("too-large", "length is at most 4 MiB");
  const char *enc = jgets(req, "encoding");
  int b64 = enc && !strcmp(enc, "base64");
  if (enc && !b64 && strcmp(enc, "utf8")) fail_code("invalid-input", "encoding must be utf8 or base64");
  int pfd = o2(AT_FDCWD, path, O_PATH, 0, RESOLVE_NO_MAGICLINKS);
  if (pfd < 0) fail_errno(errno, path);
  struct statx sx;
  if (xstatx(pfd, "", AT_EMPTY_PATH, &sx)) fail_errno(errno, path);
  int fd = reopen_read(pfd, &sx);
  unsigned char *data = malloc((size_t)length + 1);
  if (!data) oom();
  size_t got = 0;
  while ((long long)got < length) {
    ssize_t r = pread(fd, data + got, (size_t)length - got, offset + (off_t)got);
    if (r < 0) { if (errno == EINTR) continue; fail_errno(errno, "read"); }
    if (!r) break;
    got += (size_t)r;
  }
  int eof = (unsigned long long)(offset + (long long)got) >= sx.stx_size;
  if (!b64) {
    /* Valid UTF-8 only; an incomplete sequence at a chunk end is left for the next read. */
    size_t i = 0;
    while (i < got) {
      size_t l = utf8_len(data + i, got - i);
      if (l) { i += l; continue; }
      if (!eof && got - i < 4 && (data[i] & 0xC0) == 0xC0) break;
      fail_code("invalid-input", "the file is not UTF-8 text; read it with encoding base64");
    }
    if (i < got) { got = i; eof = 0; }
  }
  char rev[96]; rev_of(fd, &sx, rev);
  begin_ok();
  bstr(&out, "{\"data\":");
  if (b64) { bput(&out, "\"", 1); b64enc(&out, data, got); bput(&out, "\"", 1); }
  else bjson(&out, (const char *)data, got, NULL);
  bfmt(&out, ",\"encoding\":\"%s\",\"bytes\":%zu,\"eof\":%s,\"size\":%llu,\"rev\":", b64 ? "base64" : "utf8", got, eof ? "true" : "false",
       (unsigned long long)sx.stx_size);
  bjs(&out, rev);
  bstr(&out, "}");
  end_ok();
}

/* The data of a write, decoded. */
static unsigned char *write_data(const jv *req, size_t *n) {
  jv *d = jget(req, "data");
  if (!d || d->t != J_STR) fail_code("missing-input", "data is required");
  const char *enc = jgets(req, "encoding");
  if (enc && !strcmp(enc, "base64")) {
    unsigned char *o; long l = b64dec(d->s, d->sn, &o);
    if (l < 0) fail_code("invalid-input", "data is not valid base64");
    *n = (size_t)l;
    if (*n > WRITE_MAX) fail_code("too-large", "data is at most 4 MiB");
    return o;
  }
  if (enc && strcmp(enc, "utf8")) fail_code("invalid-input", "encoding must be utf8 or base64");
  if (d->sn > WRITE_MAX) fail_code("too-large", "data is at most 4 MiB");
  *n = d->sn;
  return (unsigned char *)d->s;
}

static char tmpname[64];
static int pfd_tmp = -1;
static void drop_tmp(void) { if (pfd_tmp >= 0 && tmpname[0]) unlinkat(pfd_tmp, tmpname, 0); tmpname[0] = 0; }

static void write_all(int fd, const unsigned char *p, size_t n) {
  size_t off = 0;
  while (off < n) {
    ssize_t w = write(fd, p + off, n - off);
    /* Review F10: ENOSPC/EDQUOT while writing a temp file leaves nothing behind (no-op for an in-place write). */
    if (w < 0) { if (errno == EINTR) continue; int e = errno; drop_tmp(); fail_errno(e, "write"); }
    off += (size_t)w;
  }
}

static void sync_dir(int pfd) {
  int d = openat(pfd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (d >= 0) { fsync(d); close(d); }
}

/* Review F10: temp files of an earlier helper that was killed (timeout) before it could drop them: this user's
 * `.aura-fs-<16 hex>.tmp` regular files in the parent, older than 10 minutes, are removed before a new one. */
#define TMP_STALE_S 600
static void sweep_tmp(int pfd) {
  int d = openat(pfd, ".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (d < 0) return;
  DIR *dir = fdopendir(d);
  if (!dir) { close(d); return; }
  time_t now = time(NULL);
  struct dirent *de;
  while ((de = readdir(dir))) {
    const char *nm = de->d_name;
    if (strlen(nm) != 29 || strncmp(nm, ".aura-fs-", 9) || strcmp(nm + 25, ".tmp")) continue;
    int hex = 1;
    for (int i = 9; i < 25; i++) if (!isxdigit((unsigned char)nm[i])) hex = 0;
    struct statx sx;
    if (!hex || xstatx(pfd, nm, AT_SYMLINK_NOFOLLOW, &sx) || !S_ISREG(sx.stx_mode) || sx.stx_uid != geteuid()) continue;
    if (now - (time_t)sx.stx_mtime.tv_sec > TMP_STALE_S) unlinkat(pfd, nm, 0);
  }
  closedir(dir);
}

/* A new temp file in the parent with the content; returns its fd. */
static int temp_with(int pfd, const unsigned char *p, size_t n, unsigned mode) {
  sweep_tmp(pfd);
  unsigned char r[8];
  if (getrandom(r, sizeof r, 0) != sizeof r) fail_errno(errno, "getrandom");
  snprintf(tmpname, sizeof tmpname, ".aura-fs-%02x%02x%02x%02x%02x%02x%02x%02x.tmp", r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7]);
  pfd_tmp = pfd;
  int fd = openat(pfd, tmpname, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) { tmpname[0] = 0; fail_errno(errno, "create a temporary file"); }
  write_all(fd, p, n);
  if (fchmod(fd, mode & 0777)) { int e = errno; drop_tmp(); fail_errno(e, "chmod"); }
  if (fsync(fd)) { int e = errno; drop_tmp(); fail_errno(e, "fsync"); }
  return fd;
}

static void fail_after_tmp(const char *code, const char *msg) { drop_tmp(); fail_code(code, msg); }

/* The current regular target of a content write: its statx and an open read fd. */
static int target_file(int pfd, const char *name, struct statx *sx) {
  if (xstatx(pfd, name, AT_SYMLINK_NOFOLLOW, sx)) fail_errno(errno, name);
  if (S_ISLNK(sx->stx_mode)) fail_code("is-symlink", "the target is a symbolic link; name the real path");
  if (S_ISDIR(sx->stx_mode)) fail_code("is-directory", "the target is a directory");
  if (!S_ISREG(sx->stx_mode)) fail_code("not-regular", "the target is not a regular file");
  int fd = openat(pfd, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY | O_CLOEXEC);
  if (fd < 0) fail_errno(errno, name);
  return fd;
}

static void check_rev(int fd, const struct statx *sx, const char *want, char rev[96]) {
  rev_of(fd, sx, rev);
  if (want && strcmp(want, rev)) fail_after_tmp("rev-mismatch", "the file changed since that revision");
}

static void check_expect(const jv *req, int pfd, const char *name, const char *path, const char *field) {
  jv *e = jget(jget(req, "expect"), field);
  facts_t f; facts_of(pfd, name, 1, &f);
  if (!facts_match(e, path, &f)) fail_after_tmp("stale", "the target is no longer what the owner approved; ask again");
}

static void op_write(const jv *req) {
  const char *intent = jgets(req, "intent");
  if (!intent) fail_code("missing-input", "intent is required");
  char *path = expand_path(jgets(req, "path"), "path");
  char *parent; const char *name; split(path, &parent, &name);
  int pfd = open_parent(parent);
  const char *want = jgets(req, "expectedRev");
  char rev[96];

  if (!strcmp(intent, "truncate")) {
    long long length = jgetn(req, "length", -1);
    if (length < 0) fail_code("missing-input", "length is required");
    struct statx sx; int rfd = target_file(pfd, name, &sx);
    check_expect(req, pfd, name, path, "target");   /* destructive: only with the approved facts */
    /* Review F8 (defence in depth beside the gate's hash): the length the owner approved, never a growth. */
    if (jgetn(jget(req, "expect"), "length", -1) != length) fail_code("stale", "the length is not the one the owner approved; ask again");
    if ((unsigned long long)length > sx.stx_size) fail_code("invalid-input", "length is larger than the file: a truncate only shortens it");
    check_rev(rfd, &sx, want, rev);
    int fd = openat(pfd, name, O_WRONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY | O_CLOEXEC);
    if (fd < 0) fail_errno(errno, name);
    struct statx again;
    if (xstatx(fd, "", AT_EMPTY_PATH, &again) || again.stx_ino != sx.stx_ino || !S_ISREG(again.stx_mode)) fail_code("stale", "the file was replaced meanwhile");
    if (ftruncate(fd, length) || fsync(fd)) fail_errno(errno, "truncate");
    xstatx(rfd, "", AT_EMPTY_PATH, &again); rev_of(rfd, &again, rev);
    begin_ok(); bstr(&out, "{\"rev\":"); bjs(&out, rev); bfmt(&out, ",\"size\":%lld}", length); end_ok();
  }

  size_t n; unsigned char *data = write_data(req, &n);
  char newrev[96]; rev_of_mem(data, n, newrev);

  if (!strcmp(intent, "create")) {
    long long fm = jgetn(req, "fileMode", -1);
    mode_t um = umask(0); umask(um);
    unsigned mode = fm >= 0 ? (unsigned)fm & 0777 : (0666u & ~um);
    struct statx sx;
    if (!xstatx(pfd, name, AT_SYMLINK_NOFOLLOW, &sx)) fail_code("exists", "the file exists; edit or replace it");
    int fd = temp_with(pfd, data, n, mode);
    close(fd);
    if (renameat2(pfd, tmpname, pfd, name, RENAME_NOREPLACE)) {
      int e = errno;
      if (e == EINVAL) {
        /* No RENAME_NOREPLACE on this filesystem: link is no-replace too. */
        if (linkat(pfd, tmpname, pfd, name, 0)) { e = errno; drop_tmp(); fail_errno(e, name); }
        drop_tmp();
      } else { drop_tmp(); fail_errno(e, name); }
    }
    tmpname[0] = 0;
    sync_dir(pfd);
    begin_ok(); bstr(&out, "{\"rev\":"); bjs(&out, newrev); bfmt(&out, ",\"size\":%zu}", n); end_ok();
  }

  int edit = !strcmp(intent, "edit"), replace = !strcmp(intent, "replace");
  if (!edit && !replace) fail_code("invalid-input", "intent must be create, edit, replace or truncate");
  if (edit && !want) fail_code("missing-input", "an edit needs expectedRev");
  if (edit && n == 0) fail_code("invalid-input", "an empty edit is a truncate");
  const char *m = jgets(req, "mode");
  int inplace = m && !strcmp(m, "in-place");
  if (m && !inplace && strcmp(m, "atomic")) fail_code("invalid-input", "mode must be atomic or in-place");
  struct statx sx; int rfd = target_file(pfd, name, &sx);
  if (replace) check_expect(req, pfd, name, path, "target");
  check_rev(rfd, &sx, want, rev);

  if (inplace) {
    int fd = openat(pfd, name, O_WRONLY | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY | O_CLOEXEC);
    if (fd < 0) fail_errno(errno, name);
    struct statx again;
    if (xstatx(fd, "", AT_EMPTY_PATH, &again) || again.stx_ino != sx.stx_ino || !S_ISREG(again.stx_mode)) fail_code("stale", "the file was replaced meanwhile");
    if (ftruncate(fd, 0)) fail_errno(errno, "truncate");
    write_all(fd, data, n);
    if (fsync(fd)) fail_errno(errno, "fsync");
  } else {
    /* C7: an atomic replace keeps the owner and hard links only when the session owns the file alone. */
    if (sx.stx_uid != geteuid() || sx.stx_nlink != 1) {
      fail_code("not-atomic", "the file belongs to another user or has other hard links: an atomic replace would change that; send mode \"in-place\"");
    }
    int fd = temp_with(pfd, data, n, sx.stx_mode & 0777);
    close(fd);
    /* Re-check right before the switch: detects a concurrent change, does not lock. */
    struct statx now; int cfd = target_file(pfd, name, &now);
    if (now.stx_ino != sx.stx_ino) fail_after_tmp("rev-mismatch", "the file was replaced meanwhile");
    char rev2[96]; rev_of(cfd, &now, rev2);
    if (strcmp(rev2, rev)) fail_after_tmp("rev-mismatch", "the file changed meanwhile");
    close(cfd);
    if (renameat(pfd, tmpname, pfd, name)) { int e = errno; drop_tmp(); fail_errno(e, name); }
    tmpname[0] = 0;
    sync_dir(pfd);
  }
  begin_ok(); bstr(&out, "{\"rev\":"); bjs(&out, newrev); bfmt(&out, ",\"size\":%zu}", n); end_ok();
}

static int walk_mkdir(const char *path, unsigned mode, int *created) {
  int dfd = o2(AT_FDCWD, "/", O_PATH | O_DIRECTORY, 0, RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS);
  if (dfd < 0) fail_errno(errno, "/");
  const char *p = path;
  while (*p) {
    while (*p == '/') p++;
    if (!*p) break;
    const char *s = p; while (*p && *p != '/') p++;
    char comp[NAME_MAX + 1]; size_t l = (size_t)(p - s);
    if (l > NAME_MAX) fail_code("invalid-path", "a path component is too long");
    memcpy(comp, s, l); comp[l] = 0;
    int nfd = openat(dfd, comp, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (nfd < 0 && errno == ENOENT) {
      if (mkdirat(dfd, comp, mode) && errno != EEXIST) fail_errno(errno, comp);
      *created = 1;
      nfd = openat(dfd, comp, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    }
    if (nfd < 0) {
      if (errno == ELOOP) fail_code("is-symlink", "the path contains a symbolic link; name the real path");
      fail_errno(errno, comp);
    }
    close(dfd); dfd = nfd;
  }
  return dfd;
}

static void op_mkdir(const jv *req) {
  char *path = expand_path(jgets(req, "path"), "path");
  long long fm = jgetn(req, "fileMode", 0777);
  unsigned mode = (unsigned)fm & 0777;
  int created = 0;
  if (jgetb(req, "parents")) {
    int fd = walk_mkdir(path, mode, &created);
    close(fd);
  } else {
    char *parent; const char *name; split(path, &parent, &name);
    int pfd = open_parent(parent);
    if (mkdirat(pfd, name, mode)) fail_errno(errno, name);
    created = 1;
  }
  begin_ok(); bfmt(&out, "{\"created\":%s}", created ? "true" : "false"); end_ok();
}

static void op_move(const jv *req) {
  char *from = expand_path(jgets(req, "from"), "from"), *to = expand_path(jgets(req, "to"), "to");
  char *fp, *tp; const char *fname, *tname;
  split(from, &fp, &fname); split(to, &tp, &tname);
  int fpfd = open_parent(fp), tpfd = open_parent(tp);
  struct statx sx;
  if (xstatx(fpfd, fname, AT_SYMLINK_NOFOLLOW, &sx)) fail_errno(errno, from);
  if (S_ISLNK(sx.stx_mode)) fail_code("is-symlink", "the source is a symbolic link; name the real path");
  const char *want = jgets(req, "expectedRev");
  if (want) {
    char rev[96]; int rfd = target_file(fpfd, fname, &sx);
    check_rev(rfd, &sx, want, rev);
    close(rfd);
  }
  int replace = jgetb(req, "replace");
  /* Review F7: overwrite only what the owner approved to be replaced; with nothing approved there, never overwrite
   * (a file that appeared since the plan is refused by RENAME_NOREPLACE, not clobbered). */
  int overwrite = 0;
  if (replace) {
    check_expect(req, fpfd, fname, from, "target");
    jv *re = jget(jget(req, "expect"), "replaced");
    facts_t f; facts_of(tpfd, tname, 1, &f);
    if (re ? !facts_match(re, to, &f) : f.present) fail_code("stale", "the target is no longer what the owner approved; ask again");
    if (f.present && !strcmp(f.type, "symlink")) fail_code("is-symlink", "the target is a symbolic link");
    overwrite = re != NULL;
  }
  if (renameat2(fpfd, fname, tpfd, tname, overwrite ? 0 : RENAME_NOREPLACE)) {
    if (errno == EEXIST && replace) fail_code("stale", "something appeared at the target since the owner approved; ask again");
    if (errno == EINVAL && !overwrite) fail_code("kernel-feature", "this filesystem has no no-replace rename; the API refuses rather than risk overwriting");
    fail_errno(errno, to);
  }
  sync_dir(fpfd); if (strcmp(fp, tp)) sync_dir(tpfd);
  begin_ok(); bstr(&out, "{}"); end_ok();
}

static void op_delete(const jv *req) {
  char *path = expand_path(jgets(req, "path"), "path");
  char *parent; const char *name; split(path, &parent, &name);
  int pfd = open_parent(parent);
  struct statx sx;
  if (xstatx(pfd, name, AT_SYMLINK_NOFOLLOW, &sx)) fail_errno(errno, path);
  if (S_ISLNK(sx.stx_mode)) fail_code("is-symlink", "the target is a symbolic link; name the real path");
  int recursive = jgetb(req, "recursive");
  /* Re-check the approved facts in this process, with the parent held (§3.5 step 4d). */
  jv *e = jget(jget(req, "expect"), "target");
  facts_t f; facts_of(pfd, name, recursive || !S_ISDIR(sx.stx_mode), &f);
  if (!facts_match(e, path, &f)) fail_code("stale", "the target is no longer what the owner approved; ask again");
  long long removed = 1;
  if (recursive && S_ISDIR(sx.stx_mode)) {
    int dfd = openat(pfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (dfd < 0) fail_errno(errno, name);
    struct statx dx; xstatx(dfd, "", AT_EMPTY_PATH, &dx);
    if (dx.stx_ino != f.ino) fail_code("stale", "the directory was replaced meanwhile");
    walk_t w; memset(&w, 0, sizeof w); sha_init(&w.sha);
    w.rootdev = devof(&dx); w.rootmnt = dx.stx_mnt_id; w.del = 1;
    walk(dfd, "", &w);
    close(dfd);
    removed += w.entries;
  }
  if (unlinkat(pfd, name, S_ISDIR(sx.stx_mode) ? AT_REMOVEDIR : 0)) fail_errno(errno, path);
  sync_dir(pfd);
  begin_ok(); bfmt(&out, "{\"deleted\":%lld}", removed); end_ok();
}

/* The facts a destructive request's approval binds (core FsPlan). */
static void op_plan(const jv *req, const char *op) {
  buf_t b = {0};
  if (!strcmp(op, "delete")) {
    char *path = expand_path(jgets(req, "path"), "path");
    char *parent; const char *name; split(path, &parent, &name);
    int pfd = open_parent(parent);
    int recursive = jgetb(req, "recursive");
    struct statx sx;
    if (xstatx(pfd, name, AT_SYMLINK_NOFOLLOW, &sx)) fail_errno(errno, path);
    if (S_ISLNK(sx.stx_mode)) fail_code("is-symlink", "the target is a symbolic link; name the real path");
    facts_t f; facts_of(pfd, name, recursive || !S_ISDIR(sx.stx_mode), &f);
    /* Review F4: `recursive` on anything but a directory is a plain delete (the dialog names the file and its size). */
    bfmt(&b, "{\"class\":\"%s\",\"target\":", recursive && S_ISDIR(sx.stx_mode) ? "delete-recursive" : "delete");
    put_facts(&b, path, &f);
    bstr(&b, "}");
  } else if (!strcmp(op, "write")) {
    const char *intent = jgets(req, "intent");
    int trunc = intent && !strcmp(intent, "truncate");
    if (!intent || (!trunc && strcmp(intent, "replace"))) fail_code("invalid-input", "only replace and truncate are planned");
    char *path = expand_path(jgets(req, "path"), "path");
    char *parent; const char *name; split(path, &parent, &name);
    int pfd = open_parent(parent);
    struct statx sx; int rfd = target_file(pfd, name, &sx); close(rfd);
    /* Review F8: a truncate only shortens (a larger length would grow a sparse file under a "Cut" dialog). */
    if (trunc && (unsigned long long)jgetn(req, "length", 0) > sx.stx_size) fail_code("invalid-input", "length is larger than the file: a truncate only shortens it");
    facts_t f; facts_of(pfd, name, 1, &f);
    bfmt(&b, "{\"class\":\"%s\",\"target\":", trunc ? "truncate" : "replace");
    put_facts(&b, path, &f);
    if (trunc) bfmt(&b, ",\"length\":%lld", jgetn(req, "length", 0));
    bstr(&b, "}");
  } else if (!strcmp(op, "move")) {
    char *from = expand_path(jgets(req, "from"), "from"), *to = expand_path(jgets(req, "to"), "to");
    char *fp, *tp; const char *fname, *tname;
    split(from, &fp, &fname); split(to, &tp, &tname);
    int fpfd = open_parent(fp), tpfd = open_parent(tp);
    facts_t f; facts_of(fpfd, fname, 1, &f);
    if (!f.present) fail_code("not-found", "the source does not exist");
    if (!strcmp(f.type, "symlink")) fail_code("is-symlink", "the source is a symbolic link; name the real path");
    facts_t t; facts_of(tpfd, tname, 1, &t);
    if (t.present && !strcmp(t.type, "symlink")) fail_code("is-symlink", "the target is a symbolic link");
    bstr(&b, "{\"class\":\"move-replace\",\"target\":"); put_facts(&b, from, &f);
    if (t.present) { bstr(&b, ",\"replaced\":"); put_facts(&b, to, &t); }
    bstr(&b, "}");
  } else fail_code("invalid-input", "only delete, replace, truncate and a replacing move are planned");
  begin_ok(); bput(&out, b.p, b.n); end_ok();
}

int main(int argc, char **argv) {
  (void)argv;
  /* First: no same-uid process may open /proc/<pid>/fd/0|1 (steal the request, forge the answer). Staged 0711, the
   * exec is non-dumpable already; this holds for any other way it is run. */
  prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);
  if (argc != 1) { fputs("usage: aura-fs < request.json\n", stderr); return 125; }
  /* Unprivileged by design (G2): never act as root. */
  if (geteuid() == 0 || getuid() == 0) fail_code("permission-denied", "aura-fs never runs as root");
  buf_t in = {0};
  char chunk[65536];
  for (;;) {
    ssize_t r = read(0, chunk, sizeof chunk);
    if (r < 0) { if (errno == EINTR) continue; return 125; }
    if (!r) break;
    if (in.n + (size_t)r > REQ_MAX) fail_code("too-large", "the request is larger than 8 MiB");
    bput(&in, chunk, (size_t)r);
  }
  if (!in.n) fail_code("invalid-input", "no request on stdin");
  jp = in.p; je = in.p + in.n;
  jv *req = jval();
  jws();
  if (jp != je || req->t != J_OBJ) fail_code("invalid-input", "the request must be one JSON object");
  const char *op = jgets(req, "op");
  if (!op) fail_code("missing-input", "op is required");
  if (jgetb(req, "plan")) op_plan(req, op);
  if (!strcmp(op, "stat")) op_stat(req);
  if (!strcmp(op, "list")) op_list(req);
  if (!strcmp(op, "read")) op_read(req);
  if (!strcmp(op, "write")) op_write(req);
  if (!strcmp(op, "mkdir")) op_mkdir(req);
  if (!strcmp(op, "move")) op_move(req);
  if (!strcmp(op, "delete")) op_delete(req);
  fail_code("invalid-input", "unknown op");
  return 125;
}
