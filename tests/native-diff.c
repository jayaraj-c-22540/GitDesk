#include <gtk/gtk.h>
#include <webkit2/webkit2.h>

static int exit_status = 1;
static const char *script_path;
static const char *repo_path;
static const char *snapshot_path;
static gboolean started = FALSE;

static void window_closed(GtkWidget *widget, gpointer data) {
    (void)widget;
    (void)data;
    if (gtk_main_level() > 0) gtk_main_quit();
}

static gboolean timed_out(gpointer data) {
    (void)data;
    g_printerr("Native diff test timed out\n");
    gtk_main_quit();
    return G_SOURCE_REMOVE;
}

static void snapshot_done(GObject *source, GAsyncResult *result, gpointer data) {
    (void)data;
    GError *error = NULL;
    cairo_surface_t *surface = webkit_web_view_get_snapshot_finish(WEBKIT_WEB_VIEW(source), result, &error);
    if (!surface) {
        g_printerr("Native snapshot: %s\n", error->message);
        g_error_free(error);
    } else {
        cairo_status_t status = cairo_surface_write_to_png(surface, snapshot_path);
        if (status == CAIRO_STATUS_SUCCESS) exit_status = 0;
        else g_printerr("Native snapshot: %s\n", cairo_status_to_string(status));
        cairo_surface_destroy(surface);
    }
    gtk_main_quit();
}

static void test_done(GObject *source, GAsyncResult *result, gpointer data) {
    (void)data;
    GError *error = NULL;
    JSCValue *value = webkit_web_view_call_async_javascript_function_finish(WEBKIT_WEB_VIEW(source), result, &error);
    if (!value) {
        g_printerr("Native diff regression: %s\n", error->message);
        g_error_free(error);
        gtk_main_quit();
        return;
    }
    char *text = jsc_value_to_string(value);
    g_print("%s\n", text);
    g_free(text);
    g_object_unref(value);
    webkit_web_view_get_snapshot(WEBKIT_WEB_VIEW(source), WEBKIT_SNAPSHOT_REGION_VISIBLE,
        WEBKIT_SNAPSHOT_OPTIONS_NONE, NULL, snapshot_done, NULL);
}

static void loaded(WebKitWebView *view, WebKitLoadEvent event, gpointer data) {
    (void)data;
    if (event != WEBKIT_LOAD_FINISHED || started) return;
    started = TRUE;
    GError *error = NULL;
    char *script = NULL;
    gsize length = 0;
    if (!g_file_get_contents(script_path, &script, &length, &error)) {
        g_printerr("Native test script: %s\n", error->message);
        g_error_free(error);
        gtk_main_quit();
        return;
    }
    GVariantBuilder arguments;
    g_variant_builder_init(&arguments, G_VARIANT_TYPE_VARDICT);
    g_variant_builder_add(&arguments, "{sv}", "repo", g_variant_new_string(repo_path));
    GVariant *values = g_variant_ref_sink(g_variant_builder_end(&arguments));
    char *body = g_strconcat(script, "\nreturn await runNativeDiffTest(repo);", NULL);
    webkit_web_view_call_async_javascript_function(view, body, -1, values,
        NULL, NULL, NULL, test_done, NULL);
    g_variant_unref(values);
    g_free(script);
    g_free(body);
}

int main(int argc, char **argv) {
    if (argc != 5) {
        g_printerr("Usage: native-diff URL REPOSITORY SCRIPT SNAPSHOT\n");
        return 2;
    }
    if (!gtk_init_check(NULL, NULL)) {
        g_printerr("A desktop display is required for native diff validation\n");
        return 2;
    }
    repo_path = argv[2];
    script_path = argv[3];
    snapshot_path = argv[4];
    GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    g_object_ref_sink(window);
    GtkWidget *widget = webkit_web_view_new();
    WebKitWebView *view = WEBKIT_WEB_VIEW(widget);
    webkit_settings_set_enable_html5_local_storage(webkit_web_view_get_settings(view), FALSE);
    webkit_settings_set_enable_page_cache(webkit_web_view_get_settings(view), FALSE);
    gtk_window_set_title(GTK_WINDOW(window), "GitDesk native diff regression");
    gtk_window_set_default_size(GTK_WINDOW(window), 1440, 1000);
    gtk_container_add(GTK_CONTAINER(window), widget);
    g_signal_connect(view, "load-changed", G_CALLBACK(loaded), NULL);
    g_signal_connect(window, "destroy", G_CALLBACK(window_closed), NULL);
    g_timeout_add_seconds(45, timed_out, NULL);
    webkit_web_view_load_uri(view, argv[1]);
    gtk_widget_show_all(window);
    gtk_main();
    gtk_widget_destroy(window);
    g_object_unref(window);
    return exit_status;
}
