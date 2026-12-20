#include <jni.h>
#include <string>
#include <cstdlib>
#include <cstring>
#include <pthread.h>
#include <unistd.h>
#include <android/log.h>
#include "node.h"

static int pipe_out[2], pipe_err[2];
static const char *TAG = "KARAOKE-NODE";
static void *pump(void *arg) {
    int fd = *(int *)arg; int prio = (fd == pipe_err[0]) ? ANDROID_LOG_ERROR : ANDROID_LOG_INFO;
    char buf[2048]; ssize_t n;
    while ((n = read(fd, buf, sizeof buf - 1)) > 0) { if (buf[n - 1] == '\n') --n; buf[n] = 0; __android_log_write(prio, TAG, buf); }
    return 0;
}
static void redirect() {
    setvbuf(stdout, 0, _IONBF, 0); pipe(pipe_out); dup2(pipe_out[1], STDOUT_FILENO);
    setvbuf(stderr, 0, _IONBF, 0); pipe(pipe_err); dup2(pipe_err[1], STDERR_FILENO);
    pthread_t t1, t2; pthread_create(&t1, 0, pump, &pipe_out[0]); pthread_detach(t1); pthread_create(&t2, 0, pump, &pipe_err[0]); pthread_detach(t2);
}

// O libuv exige que todos os argumentos fiquem em memória contínua.
extern "C" JNIEXPORT jint JNICALL
Java_com_karaoke_app_NodeRunner_startNode(JNIEnv *env, jclass, jobjectArray arguments, jstring modulesPath) {
    const char *mp = env->GetStringUTFChars(modulesPath, 0); setenv("NODE_PATH", mp, 1); env->ReleaseStringUTFChars(modulesPath, mp);
    jsize argc = env->GetArrayLength(arguments);
    size_t total = 0;
    for (int i = 0; i < argc; i++) { jstring s = (jstring)env->GetObjectArrayElement(arguments, i); const char *c = env->GetStringUTFChars(s, 0); total += strlen(c) + 1; env->ReleaseStringUTFChars(s, c); }
    char *buf = (char *)calloc(total, 1); char **argv = (char **)calloc(argc + 1, sizeof(char *)); char *pos = buf;
    for (int i = 0; i < argc; i++) { jstring s = (jstring)env->GetObjectArrayElement(arguments, i); const char *c = env->GetStringUTFChars(s, 0); size_t l = strlen(c); memcpy(pos, c, l); pos[l] = 0; argv[i] = pos; pos += l + 1; env->ReleaseStringUTFChars(s, c); }
    redirect();
    return jint(node::Start(argc, argv));
}
