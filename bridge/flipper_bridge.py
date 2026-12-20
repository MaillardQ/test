#!/usr/bin/env python3
"""
Bridge Flipper Zero ⇄ WebSocket (alternative à l'app iOS FlipperLink, et outil de développement).

Même protocole que FlipperLink :
  - message binaire WS  = un message RPC Flipper complet (préfixe varint inclus), dans les deux sens
  - message texte WS    = JSON de statut {"t":"status","flipper":"connected",...}

Modes :
  python flipper_bridge.py --mock                 # Flipper simulé (aucun matériel)
  python flipper_bridge.py                        # Flipper branché en USB (détection auto)
  python flipper_bridge.py --serial /dev/ttyACM0  # port série explicite
Options : --host 0.0.0.0 --port 8765 --token SECRET (conseillé hors de chez soi)
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import threading
import time
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "pb"))

import websockets  # noqa: E402
from websockets.asyncio.server import serve  # noqa: E402

from framing import FrameSplitter, delimit  # noqa: E402

# Main{command_id: 65000, gui_stop_screen_stream_request{}} — envoyé quand le client se déconnecte
STOP_STREAM = delimit(bytes.fromhex("08e8fb03aa0100"))
RESERVED_ID = 65000


class Bridge:
    """Relie une source Flipper (USB ou simulée) à un unique client WebSocket."""

    def __init__(self, flipper, token: str | None):
        self.flipper = flipper
        self.token = token
        self.client = None
        self.loop: asyncio.AbstractEventLoop | None = None
        self.muted = False
        flipper.on_message = self._from_flipper
        flipper.on_status = self._status_changed

    # --- Flipper → client ---
    def _from_flipper(self, msg: bytes):
        if self.muted:
            return  # réponses destinées au client précédent : ignorées jusqu'à la 1re requête du nouveau
        if self.loop and self.client:
            asyncio.run_coroutine_threadsafe(self._send(msg), self.loop)

    def _status_changed(self):
        if self.loop and self.client:
            asyncio.run_coroutine_threadsafe(self._send(json.dumps(self.flipper.status())), self.loop)

    async def _send(self, data):
        c = self.client
        if c is None:
            return
        try:
            await c.send(data)
        except websockets.ConnectionClosed:
            pass

    # --- client → Flipper ---
    async def handler(self, ws):
        if self.token:
            q = parse_qs(urlparse(ws.request.path).query)
            if q.get("token", [""])[0] != self.token:
                await ws.close(4401, "token invalide")
                return
        if self.client is not None:
            await self.client.close(4000, "remplacé par un autre client")
        self.client = ws
        self.muted = True
        peer = ws.remote_address
        print(f"[ws] client connecté {peer}")
        await self._send(json.dumps(self.flipper.status()))
        try:
            async for data in ws:
                if isinstance(data, str):
                    try:
                        m = json.loads(data)
                    except ValueError:
                        continue
                    if m.get("t") == "hello":
                        await self._send(json.dumps(self.flipper.status()))
                    continue
                self.muted = False
                self.flipper.write(data)
        except websockets.ConnectionClosed:
            pass
        finally:
            if self.client is ws:
                self.client = None
                self.flipper.write(STOP_STREAM)  # inutile de laisser le Flipper streamer dans le vide
            print(f"[ws] client déconnecté {peer}")

    async def run(self, host: str, port: int):
        self.loop = asyncio.get_running_loop()
        self.flipper.start()
        async with serve(self.handler, host, port, max_size=2**20, ping_interval=20):
            tok = f"/?token={self.token}" if self.token else ""
            print(f"[ws] en écoute sur ws://{host}:{port}{tok}")
            await asyncio.Future()


class UsbFlipper:
    """Flipper Zero en USB (CDC série). Ouvre une session RPC via la CLI : start_rpc_session."""

    def __init__(self, port: str | None):
        self.port_arg = port
        self.on_message = lambda m: None
        self.on_status = lambda: None
        self.ser = None
        self.name = None
        self.state = "disconnected"
        self.lock = threading.Lock()

    def status(self):
        return {"t": "status", "flipper": self.state, "name": self.name, "via": "usb"}

    def _set(self, state):
        if state != self.state:
            self.state = state
            print(f"[flipper] {state}")
            self.on_status()

    def start(self):
        threading.Thread(target=self._loop, daemon=True).start()

    def _find_port(self):
        import serial.tools.list_ports
        for p in serial.tools.list_ports.comports():
            if "VID:PID=0483:5740" in (p.hwid or ""):
                return p.device
        return None

    def _open(self):
        import serial
        port = self.port_arg or self._find_port()
        if not port:
            raise IOError("Flipper introuvable en USB")
        ser = serial.Serial(port, 230400, timeout=0.2)
        ser.reset_input_buffer()
        ser.write(b"\r")
        # attendre l'invite CLI ">: " (une session RPC précédente est fermée en réouvrant le port)
        deadline = time.monotonic() + 3
        buf = b""
        while b">: " not in buf and time.monotonic() < deadline:
            buf += ser.read(256)
        if b">: " not in buf:
            ser.write(b"\r")
            time.sleep(0.3)
            ser.reset_input_buffer()
        ser.write(b"start_rpc_session\r")
        ser.read_until(b"\n")  # écho de la commande
        self.name = os.path.basename(port)
        return ser

    def _loop(self):
        while True:
            try:
                self._set("connecting")
                self.ser = self._open()
                self._set("connected")
                splitter = FrameSplitter()
                while True:
                    chunk = self.ser.read(4096)
                    if chunk:
                        for msg in splitter.push(chunk):
                            self.on_message(msg)
            except Exception as e:  # noqa: BLE001 — on reconnecte quoi qu'il arrive
                print(f"[flipper] {e}")
                try:
                    if self.ser:
                        self.ser.close()
                except Exception:  # noqa: BLE001
                    pass
                self.ser = None
                self._set("disconnected")
                time.sleep(2)

    def write(self, data: bytes):
        with self.lock:
            if self.ser:
                try:
                    self.ser.write(data)
                except Exception as e:  # noqa: BLE001
                    print(f"[flipper] écriture : {e}")


def main():
    ap = argparse.ArgumentParser(description="Bridge Flipper Zero ⇄ WebSocket pour le plugin Flipper Remote (Even G2)")
    ap.add_argument("--mock", action="store_true", help="Flipper simulé, sans matériel")
    ap.add_argument("--serial", help="port série du Flipper (auto par défaut)")
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--token", default=os.environ.get("FLIPPER_BRIDGE_TOKEN"))
    a = ap.parse_args()

    if a.mock:
        from mock_flipper import MockFlipper
        flipper = MockFlipper()
    else:
        flipper = UsbFlipper(a.serial)
    try:
        asyncio.run(Bridge(flipper, a.token).run(a.host, a.port))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
