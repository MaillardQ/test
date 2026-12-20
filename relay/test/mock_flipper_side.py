"""Test : joue le rôle de la page Bluefy en reliant le Flipper simulé (bridge --mock) au relais."""
import asyncio, json, sys
import websockets

RELAY, BRIDGE = sys.argv[1], sys.argv[2]

async def main():
    async with websockets.connect(RELAY) as relay, websockets.connect(BRIDGE) as bridge:
        print("[adapter] relié", flush=True)
        async def up():  # Flipper → relais
            async for m in bridge:
                if isinstance(m, str):
                    s = json.loads(m); s["via"] = "bluefy-test"; await relay.send(json.dumps(s))
                else:
                    await relay.send(m)
        async def down():  # relais → Flipper
            async for m in relay:
                if isinstance(m, str):
                    print("[adapter] texte relais :", m, flush=True)
                else:
                    await bridge.send(m)
        await asyncio.gather(up(), down())

asyncio.run(main())
