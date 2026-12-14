"""Nghma - lanceur de l'application de bureau."""
import os
import shutil
import socket
import subprocess
import sys
import threading

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from server import make_server  # noqa: E402

PORT = 47823
URL = f"http://127.0.0.1:{PORT}/"


def port_in_use():
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", PORT)) == 0


def open_window():
    try:
        import gi
        from gi.repository import GLib
        GLib.set_prgname("nghma")          # classe de fenetre -> icone correcte dans le dock
        GLib.set_application_name("Nghma")
    except Exception:
        pass
    try:
        import webview
        webview.create_window("Nghma", URL, width=1300, height=820, min_size=(900, 600),
                              background_color="#121212")
        webview.start(gui="gtk", private_mode=False,
                      storage_path=os.path.expanduser("~/.local/share/nghma/webdata"))
        return
    except Exception as e:  # noqa: BLE001
        print("pywebview indisponible, ouverture dans Chrome :", e)
    browser = shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("firefox")
    if browser and "firefox" not in browser:
        subprocess.call([browser, f"--app={URL}", "--window-size=1300,820"])
    elif browser:
        subprocess.call([browser, "--new-window", URL])


def main():
    if "--server" in sys.argv:
        make_server(PORT).serve_forever()
        return
    if not port_in_use():
        srv = make_server(PORT)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
    open_window()


if __name__ == "__main__":
    main()
