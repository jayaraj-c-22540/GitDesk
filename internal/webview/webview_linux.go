//go:build linux && cgo && !headless

package webview

/*
#cgo pkg-config: gtk+-3.0 webkit2gtk-4.1
#include <gtk/gtk.h>
#include <webkit2/webkit2.h>
#include <stdlib.h>

typedef struct {
	unsigned int window_count;
	gboolean relaunch;
} GitDeskRun;

static void send_directory_to_page(WebKitWebView *view, const char *path) {
	char *escaped = g_uri_escape_string(path ? path : "", NULL, TRUE);
	char *script = g_strdup_printf("window.gitdeskNativeDirectory(decodeURIComponent('%s'))", escaped);
	webkit_web_view_evaluate_javascript(view, script, -1, NULL, NULL, NULL, NULL, NULL);
	g_free(script);
	g_free(escaped);
}

static void on_native_message(WebKitUserContentManager *manager, WebKitJavascriptResult *result, gpointer data) {
	WebKitWebView *view = WEBKIT_WEB_VIEW(data);
	JSCValue *value = webkit_javascript_result_get_js_value(result);
	if (!jsc_value_is_string(value)) return;
	char *message = jsc_value_to_string(value);
	if (g_strcmp0(message, "pick-directory") == 0) {
		GtkWindow *parent = GTK_WINDOW(gtk_widget_get_toplevel(GTK_WIDGET(view)));
		GtkFileChooserNative *dialog = gtk_file_chooser_native_new(
			"Choose a directory", parent, GTK_FILE_CHOOSER_ACTION_SELECT_FOLDER,
			"Select", "Cancel");
		if (gtk_native_dialog_run(GTK_NATIVE_DIALOG(dialog)) == GTK_RESPONSE_ACCEPT) {
			char *filename = gtk_file_chooser_get_filename(GTK_FILE_CHOOSER(dialog));
			send_directory_to_page(view, filename);
			g_free(filename);
		} else {
			send_directory_to_page(view, "");
		}
		g_object_unref(dialog);
	} else if (g_strcmp0(message, "relaunch") == 0) {
		GitDeskRun *run = g_object_get_data(G_OBJECT(view), "gitdesk-run");
		run->relaunch = TRUE;
		gtk_main_quit();
	}
	g_free(message);
}

static void configure_web_view(WebKitWebView *view) {
	WebKitSettings *settings = webkit_web_view_get_settings(view);
	webkit_settings_set_enable_developer_extras(settings, FALSE);
	webkit_settings_set_enable_html5_local_storage(settings, FALSE);
	webkit_settings_set_enable_page_cache(settings, FALSE);
	webkit_settings_set_enable_tabs_to_links(settings, TRUE);
}

static void update_window_title(WebKitWebView *view, GParamSpec *spec, gpointer data) {
	(void)spec;
	GtkWindow *window = GTK_WINDOW(data);
	const gchar *title = webkit_web_view_get_title(view);
	if (title && *title) gtk_window_set_title(window, title);
}

static void show_popup_window(WebKitWebView *view, gpointer data) {
	(void)view;
	gtk_widget_show_all(GTK_WIDGET(data));
}

static gboolean close_popup_window(WebKitWebView *view, gpointer data) {
	(void)view;
	gtk_widget_destroy(GTK_WIDGET(data));
	return TRUE;
}

static void on_window_destroy(GtkWidget *window, gpointer data) {
	(void)window;
	GitDeskRun *run = data;
	if (--run->window_count == 0) gtk_main_quit();
}

static WebKitWebView *create_popup_web_view(WebKitWebView *source, WebKitNavigationAction *action, gpointer data) {
	(void)action;
	GitDeskRun *run = data;
	GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
	WebKitUserContentManager *manager = webkit_user_content_manager_new();
	webkit_user_content_manager_register_script_message_handler(manager, "gitdesk");
	WebKitWebView *view = g_object_new(WEBKIT_TYPE_WEB_VIEW,
		"related-view", source, "user-content-manager", manager, NULL);
	g_object_set_data(G_OBJECT(view), "gitdesk-run", run);
	g_signal_connect(manager, "script-message-received::gitdesk", G_CALLBACK(on_native_message), view);
	g_object_unref(manager);
	configure_web_view(view);
	gtk_window_set_title(GTK_WINDOW(window), "GitDesk");
	gtk_window_set_default_size(GTK_WINDOW(window), 1480, 900);
	gtk_window_set_position(GTK_WINDOW(window), GTK_WIN_POS_CENTER);
	gtk_container_add(GTK_CONTAINER(window), GTK_WIDGET(view));
	++run->window_count;
	g_signal_connect(window, "destroy", G_CALLBACK(on_window_destroy), run);
	g_signal_connect(view, "create", G_CALLBACK(create_popup_web_view), run);
	g_signal_connect(view, "ready-to-show", G_CALLBACK(show_popup_window), window);
	g_signal_connect(view, "close", G_CALLBACK(close_popup_window), window);
	g_signal_connect(view, "notify::title", G_CALLBACK(update_window_title), window);
	return view;
}

static int run_gitdesk(const char *title, const char *url, int width, int height) {
	if (!gtk_init_check(NULL, NULL)) return 2;
	WebKitUserContentManager *manager = webkit_user_content_manager_new();
	webkit_user_content_manager_register_script_message_handler(manager, "gitdesk");
	GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
	GtkWidget *view_widget = webkit_web_view_new_with_user_content_manager(manager);
	WebKitWebView *view = WEBKIT_WEB_VIEW(view_widget);
	GitDeskRun run = {1, FALSE};
	g_object_set_data(G_OBJECT(view), "gitdesk-run", &run);
	g_signal_connect(manager, "script-message-received::gitdesk", G_CALLBACK(on_native_message), view);
	g_signal_connect(window, "destroy", G_CALLBACK(on_window_destroy), &run);
	g_signal_connect(view, "create", G_CALLBACK(create_popup_web_view), &run);
	g_signal_connect(view, "notify::title", G_CALLBACK(update_window_title), window);
	gtk_window_set_title(GTK_WINDOW(window), title);
	gtk_window_set_default_size(GTK_WINDOW(window), width, height);
	gtk_window_set_position(GTK_WINDOW(window), GTK_WIN_POS_CENTER);
	gtk_container_add(GTK_CONTAINER(window), view_widget);

	configure_web_view(view);
	webkit_web_view_load_uri(view, url);
	gtk_widget_show_all(window);
	gtk_main();
	g_object_unref(manager);
	return run.relaunch ? 1 : 0;
}
*/
import "C"

import (
	"errors"
	"unsafe"
)

func Run(title, url string, width, height int) (relaunch bool, err error) {
	cTitle := C.CString(title)
	cURL := C.CString(url)
	defer C.free(unsafe.Pointer(cTitle))
	defer C.free(unsafe.Pointer(cURL))
	switch C.run_gitdesk(cTitle, cURL, C.int(width), C.int(height)) {
	case 0:
		return false, nil
	case 1:
		return true, nil
	default:
		return false, errors.New("unable to initialize GTK/WebKitGTK; verify DISPLAY and WebKitGTK installation")
	}
}
