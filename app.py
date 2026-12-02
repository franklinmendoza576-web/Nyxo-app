"""Punto de entrada principal de Nyxo."""

import ctypes
import faulthandler
import sys
import threading
import traceback

from aura_player.config import DATA_DIR, ensure_data_dirs
from aura_player.ui.app_window import AuraMusicApp


def _setup_safe_io_and_logging() -> None:
    ensure_data_dirs()
    log_path = DATA_DIR / "nyxo.log"
    try:
        if log_path.exists() and log_path.stat().st_size > 1_000_000:
            log_path.unlink()
        log_fh = open(log_path, "a", encoding="utf-8", buffering=1)
        if sys.stdout is None:
            sys.stdout = log_fh
        if sys.stderr is None:
            sys.stderr = log_fh
        faulthandler.enable(file=log_fh)
    except Exception:
        pass

    def _excepthook(exc_type, exc_value, exc_tb) -> None:
        traceback.print_exception(exc_type, exc_value, exc_tb)

    sys.excepthook = _excepthook
    threading.excepthook = lambda args: traceback.print_exception(
        args.exc_type, args.exc_value, args.exc_traceback
    )


def _set_windows_app_id() -> None:
    if sys.platform.startswith("win"):
        try:
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("Nyxo.DesktopPlayer.1")
        except Exception:
            pass


def main() -> None:
    _setup_safe_io_and_logging()
    _set_windows_app_id()
    app = AuraMusicApp()
    app.mainloop()


if __name__ == "__main__":
    main()
