package org.iloni.throwtasks;

import android.content.Context;
import android.content.Intent;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Takes what Android's share menu sends, and hands it to the web app when that asks (ADR 0026). */
@CapacitorPlugin(name = "IncomingShares")
public class IncomingSharesPlugin extends Plugin {
    /**
     * A thread for each share, as an app that is slow to hand over its files, or never does, must
     * not hold up the next one. They outlive the activity that a share came to.
     */
    private static final ExecutorService receivers = Executors.newCachedThreadPool();
    /** The plugin whose page is open now. */
    private static volatile IncomingSharesPlugin current;

    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    @Override
    public void load() {
        current = this;
        receive(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) { receive(intent); }

    @Override
    protected void handleOnDestroy() {
        if (current == this) current = null;
        worker.shutdown();
    }

    private static File directory(Context context) { return new File(context.getFilesDir(), "incoming-shares"); }

    private File directory() { return directory(getContext()); }

    private void receive(Intent intent) {
        Intent sent = IncomingShares.take(intent);
        if (sent == null) return;
        String id = IncomingShares.newId();
        Context context = getContext().getApplicationContext();
        receivers.execute(() -> {
            IncomingShares.Share share;
            try {
                share = IncomingShares.read(context, sent, id);
                IncomingShares.save(directory(context), share);
            } catch (Exception error) {
                android.util.Log.e("ThrowShares", "Could not keep a share", error);
                tell(new JSObject().put("error", "storage"));
                return;
            }
            // The window opens now, and lists the files as they come.
            tell(new JSObject());
            if (!share.sources.isEmpty()) {
                IncomingShares.copy(context, directory(context), share, () -> tell(new JSObject()));
            }
        });
    }

    private static void tell(JSObject event) {
        IncomingSharesPlugin plugin = current;
        // An error waits for the web app. A share does so in its folder.
        if (plugin != null) plugin.notifyListeners("shareAvailable", event, event.has("error"));
    }

    private interface Change {
        void run() throws Exception;
    }

    private void change(PluginCall call, Change change) {
        worker.execute(() -> {
            try {
                change.run();
                call.resolve();
            } catch (Exception error) {
                call.reject("Could not change a share.", error);
            }
        });
    }

    @PluginMethod
    public void getPending(PluginCall call) {
        worker.execute(() -> {
            try {
                call.resolve(new JSObject().put("shares", IncomingShares.pending(directory())));
            } catch (Exception error) {
                call.reject("Could not read the shares.", error);
            }
        });
    }

    /** The web app has the share now, but not all of its files. */
    @PluginMethod
    public void take(PluginCall call) {
        change(call, () -> IncomingShares.take(directory(), call.getString("id")));
    }

    /** The web app has the file now, or does not want it. */
    @PluginMethod
    public void release(PluginCall call) {
        change(call, () -> IncomingShares.release(directory(), call.getString("id"), call.getString("fileId")));
    }

    /** The web app has all of the share now, or does not want it. */
    @PluginMethod
    public void acknowledge(PluginCall call) {
        change(call, () -> IncomingShares.remove(directory(), call.getString("id")));
    }
}
