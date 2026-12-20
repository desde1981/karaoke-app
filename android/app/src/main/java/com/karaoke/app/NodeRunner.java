package com.karaoke.app;

/** Roda o servidor do karaokê (server.js) num Node.js embutido no app. */
public final class NodeRunner {
    static { System.loadLibrary("node"); System.loadLibrary("native-lib"); }
    public static native int startNode(String[] args, String modulesPath);
}
