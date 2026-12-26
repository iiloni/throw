package org.iloni.throwtasks;

import android.content.Intent;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/** Takes what Android's share menu sends, and hands it to the web app when that asks (ADR 0026). */
@CapacitorPlugin(name = "IncomingShares")
public class IncomingSharesPlugin extends Plugin {
    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    @Override
    public void load() { receive(getActivity().getIntent()); }

    @Override
    protected void handleOnNewIntent(Intent intent) { receive(intent); }

    @Override
    protected void handleOnDestroy() { worker.shutdown(); }

    private File directory() { return new File(getContext().getFilesDir(), "incoming-shares"); }

    private void receive(Intent intent) {
        Intent sent = IncomingShares.take(intent);
        if (sent == null) return;
        String id = IncomingShares.newId();
        worker.execute(() -> {
            JSObject event = new JSObject();
            try {
                JSONObject share = IncomingShares.read(sent, id);
                IncomingShares.save(directory(), share);
            } catch (Exception error) {
                android.util.Log.e("ThrowShares", "Could not keep a share", error);
                event.put("error", "storage");
            }
            // An error waits for the web app. A share does so in its folder.
            notifyListeners("shareAvailable", event, event.has("error"));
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

    /** The web app has the share now. */
    @PluginMethod
    public void acknowledge(PluginCall call) {
        String id = call.getString("id");
        worker.execute(() -> {
            IncomingShares.remove(directory(), id);
            call.resolve();
        });
    }
}
