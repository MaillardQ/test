"""
Flipper Zero simulé : répond au RPC comme un vrai (sous-ensemble) pour développer sans matériel.
Écran 128×64 rendu avec Pillow, menu navigable, fichiers Sub-GHz / Infrarouge factices.
"""
from __future__ import annotations

import threading
import time

from PIL import Image, ImageDraw, ImageFont

import application_pb2
import flipper_pb2
import storage_pb2
from framing import FrameSplitter, delimit

MENU = ["Sub-GHz", "125 kHz RFID", "NFC", "Infrared", "GPIO", "iButton", "Bad USB", "U2F", "Apps", "Settings"]

IR_TV = """Filetype: IR signals file
Version: 1
#
name: Power
type: parsed
protocol: NEC
address: 04 00 00 00
command: 08 00 00 00
#
name: Vol_up
type: parsed
protocol: NEC
address: 04 00 00 00
command: 02 00 00 00
#
name: Vol_dn
type: parsed
protocol: NEC
address: 04 00 00 00
command: 03 00 00 00
#
name: Mute
type: parsed
protocol: NEC
address: 04 00 00 00
command: 09 00 00 00
#
name: Ch_next
type: parsed
protocol: NEC
address: 04 00 00 00
command: 00 00 00 00
"""

FILES: dict[str, bytes | None] = {  # None = dossier
    "/ext/subghz": None,
    "/ext/subghz/Garage.sub": b"Filetype: Flipper SubGhz Key File\nFrequency: 433920000\n",
    "/ext/subghz/Portail.sub": b"Filetype: Flipper SubGhz Key File\nFrequency: 868350000\n",
    "/ext/subghz/Bloque_region.sub": b"Filetype: Flipper SubGhz Key File\nFrequency: 315000000\n",
    "/ext/subghz/assets": None,
    "/ext/subghz/Voiture": None,
    "/ext/subghz/Voiture/Coffre.sub": b"Filetype: Flipper SubGhz Key File\n",
    "/ext/subghz/Tests": None,
    **{f"/ext/subghz/Tests/Signal_{i:02d}.sub": b"x" for i in range(1, 26)},
    "/ext/infrared": None,
    "/ext/infrared/TV_Salon.ir": IR_TV.encode(),
    "/ext/infrared/Clim.ir": b"Filetype: IR signals file\nVersion: 1\n#\nname: On\n#\nname: Off\n#\nname: Temp_plus\n#\nname: Temp_moins\n",
}


def frame_bytes(img: Image.Image) -> bytes:
    """Image 1 bit 128×64 → format d'écran Flipper (pages de 8 lignes, bit 0 en haut)."""
    px = img.load()
    out = bytearray(1024)
    for page in range(8):
        for x in range(128):
            b = 0
            for bit in range(8):
                if px[x, page * 8 + bit]:
                    b |= 1 << bit
            out[page * 128 + x] = b
    return bytes(out)


class MockFlipper:
    def __init__(self):
        self.on_message = lambda m: None
        self.on_status = lambda: None
        self.splitter = FrameSplitter()
        self.streaming = False
        self.cursor = 0
        self.screen = "menu"  # menu | app:<nom> | rpc:<app>
        self.rpc_app: str | None = None
        self.loaded: str | None = None
        self.tx = False
        self.last_error = ""
        self.last_frame = b""
        self.lock = threading.Lock()
        self.font = ImageFont.load_default()

    # --- interface commune avec UsbFlipper ---
    def status(self):
        return {"t": "status", "flipper": "connected", "name": "Mock Flipper", "via": "mock"}

    def start(self):
        threading.Thread(target=self._stream_loop, daemon=True).start()
        print("[mock] Flipper simulé prêt")

    def write(self, data: bytes):
        for body in self.splitter.bodies(data):
            m = flipper_pb2.Main()
            m.ParseFromString(body)
            with self.lock:
                self._handle(m)

    # --- rendu écran ---
    def _draw(self) -> bytes:
        img = Image.new("1", (128, 64), 0)
        d = ImageDraw.Draw(img)
        if self.screen == "menu":
            top = max(0, min(self.cursor - 1, len(MENU) - 4))
            for row, i in enumerate(range(top, min(top + 4, len(MENU)))):
                y = 2 + row * 15
                if i == self.cursor:
                    d.rounded_rectangle([0, y - 1, 121, y + 13], radius=3, fill=1)
                    d.text((6, y + 1), MENU[i], fill=0, font=self.font)
                else:
                    d.text((6, y + 1), MENU[i], fill=1, font=self.font)
            # barre de défilement
            d.line([126, 0, 126, 63], fill=1)
            sy = int(self.cursor / (len(MENU) - 1) * 56)
            d.rectangle([124, sy, 127, sy + 7], fill=1)
        elif self.screen.startswith("app:"):
            name = self.screen[4:]
            d.rectangle([0, 0, 127, 12], fill=1)
            d.text((4, 1), name, fill=0, font=self.font)
            d.text((4, 20), "Ecran de l'app", fill=1, font=self.font)
            d.text((4, 34), f"{time.strftime('%H:%M:%S')}", fill=1, font=self.font)
            d.text((4, 50), "< Retour", fill=1, font=self.font)
        elif self.screen.startswith("rpc:"):
            d.text((4, 4), f"{self.screen[4:]} - RPC", fill=1, font=self.font)
            d.text((4, 22), (self.loaded or "").split("/")[-1][:20], fill=1, font=self.font)
            d.text((4, 40), "Emission..." if self.tx else "Pret", fill=1, font=self.font)
        return frame_bytes(img)

    def _stream_loop(self):
        while True:
            time.sleep(0.2)
            with self.lock:
                if not self.streaming:
                    continue
                f = self._draw()
                if f != self.last_frame:
                    self.last_frame = f
                    self._frame(f)

    def _frame(self, f: bytes):
        m = flipper_pb2.Main()
        m.gui_screen_frame.data = f
        self._emit(m)

    # --- RPC ---
    def _emit(self, m: flipper_pb2.Main):
        self.on_message(delimit(m.SerializeToString()))

    def _reply(self, req: flipper_pb2.Main, status=0, has_next=False, **content):
        r = flipper_pb2.Main(command_id=req.command_id, command_status=status, has_next=has_next)
        for k, v in content.items():
            if v is None:
                getattr(r, k).SetInParent()
            else:
                getattr(r, k).CopyFrom(v)
        if not content:
            r.empty.SetInParent()
        self._emit(r)

    def _app_state(self, started: bool):
        m = flipper_pb2.Main()
        m.app_state_response.state = application_pb2.APP_STARTED if started else application_pb2.APP_CLOSED
        self._emit(m)

    def _handle(self, m: flipper_pb2.Main):
        kind = m.WhichOneof("content")
        E = flipper_pb2  # noqa: N806
        if kind == "system_ping_request":
            r = flipper_pb2.Main(command_id=m.command_id)
            r.system_ping_response.data = m.system_ping_request.data
            self._emit(r)
        elif kind == "system_power_info_request":
            items = [("charge_level", "87"), ("charge_state", "discharging"), ("battery_voltage", "4.02")]
            for i, (k, v) in enumerate(items):
                r = flipper_pb2.Main(command_id=m.command_id, has_next=i < len(items) - 1)
                r.system_power_info_response.key, r.system_power_info_response.value = k, v
                self._emit(r)
        elif kind == "system_device_info_request":
            items = [("hardware_name", "Mock"), ("firmware_version", "1.3.4"), ("firmware_branch", "release"),
                     ("hardware_region_provisioned", "EU")]
            for i, (k, v) in enumerate(items):
                r = flipper_pb2.Main(command_id=m.command_id, has_next=i < len(items) - 1)
                r.system_device_info_response.key, r.system_device_info_response.value = k, v
                self._emit(r)
        elif kind == "storage_list_request":
            path = m.storage_list_request.path.rstrip("/")
            if path not in FILES or FILES[path] is not None:
                return self._reply(m, status=E.ERROR_STORAGE_NOT_EXIST)
            children = [p for p in FILES if p.rsplit("/", 1)[0] == path]
            # le vrai Flipper découpe en plusieurs réponses (has_next) : on fait pareil par paquets de 8
            chunks = [children[i:i + 8] for i in range(0, len(children), 8)] or [[]]
            for ci, chunk in enumerate(chunks):
                r = flipper_pb2.Main(command_id=m.command_id, has_next=ci < len(chunks) - 1)
                for p in chunk:
                    f = r.storage_list_response.file.add()
                    f.name = p.rsplit("/", 1)[1]
                    f.type = storage_pb2.File.DIR if FILES[p] is None else storage_pb2.File.FILE
                    f.size = 0 if FILES[p] is None else len(FILES[p])
                self._emit(r)
        elif kind == "storage_read_request":
            data = FILES.get(m.storage_read_request.path)
            if not data:
                return self._reply(m, status=E.ERROR_STORAGE_NOT_EXIST)
            parts = [data[i:i + 512] for i in range(0, len(data), 512)]
            for i, part in enumerate(parts):
                r = flipper_pb2.Main(command_id=m.command_id, has_next=i < len(parts) - 1)
                r.storage_read_response.file.data = part
                self._emit(r)
        elif kind == "gui_start_screen_stream_request":
            self.streaming = True
            self.last_frame = b""
            self._reply(m)
        elif kind == "gui_stop_screen_stream_request":
            self.streaming = False
            self._reply(m)
        elif kind == "gui_send_input_event_request":
            ev = m.gui_send_input_event_request
            from gui_pb2 import BACK, DOWN, LONG, OK, SHORT, UP
            if ev.type in (SHORT, LONG):
                if self.screen == "menu":
                    if ev.key == UP:
                        self.cursor = (self.cursor - 1) % len(MENU)
                    elif ev.key == DOWN:
                        self.cursor = (self.cursor + 1) % len(MENU)
                    elif ev.key == OK:
                        self.screen = "app:" + MENU[self.cursor]
                elif ev.key == BACK:
                    self.screen = "menu"
            self._reply(m)
        elif kind == "app_start_request":
            if self.rpc_app:
                return self._reply(m, status=E.ERROR_APP_SYSTEM_LOCKED)
            name, args = m.app_start_request.name, m.app_start_request.args
            if name not in ("Sub-GHz", "Infrared"):
                return self._reply(m, status=E.ERROR_APP_CANT_START)
            self.rpc_app = name
            self.screen = "rpc:" + name if args == "RPC" else "app:" + name
            self._reply(m)
            self._app_state(True)
        elif kind == "app_load_file_request":
            path = m.app_load_file_request.path
            if not self.rpc_app or path not in FILES:
                self.last_error = "File not found"
                return self._reply(m, status=E.ERROR_APP_CMD_ERROR)
            self.loaded = path
            self._reply(m)
        elif kind == "app_button_press_request":
            args = m.app_button_press_request.args
            if not self.loaded:
                return self._reply(m, status=E.ERROR_APP_NOT_RUNNING)
            if "Bloque" in self.loaded:
                self.last_error = "Transmission on this frequency is restricted in your region"
                return self._reply(m, status=E.ERROR_APP_CMD_ERROR)
            if self.rpc_app == "Infrared" and args not in FILES[self.loaded].decode():
                self.last_error = "Signal not found"
                return self._reply(m, status=E.ERROR_APP_CMD_ERROR)
            self.tx = True
            print(f"[mock] ÉMISSION {self.rpc_app} {self.loaded} {args}")
            self._reply(m)
        elif kind == "app_button_release_request":
            self.tx = False
            self._reply(m)
        elif kind == "app_get_error_request":
            r = flipper_pb2.Main(command_id=m.command_id)
            r.app_get_error_response.code = 1
            r.app_get_error_response.text = self.last_error
            self._emit(r)
        elif kind == "app_exit_request":
            if not self.rpc_app:
                return self._reply(m, status=E.ERROR_APP_NOT_RUNNING)
            self.rpc_app, self.loaded, self.tx = None, None, False
            self.screen = "menu"
            self._reply(m)
            self._app_state(False)
        elif kind == "stop_session":
            self._reply(m)
        else:
            self._reply(m, status=E.ERROR_NOT_IMPLEMENTED)
