"""A minimal agent: it shows in the Agents view and replies to each message people send it."""
import asyncio

from herald import Herald


async def main():
    async with Herald() as herald:
        agent = await herald.agents.register("example", name="Example agent", about="Repeats what it is told.", chat=True)
        print("Listening for messages (Ctrl+C stops)")
        while True:
            message = await agent.chat.wait()
            await agent.set("working")
            await agent.chat.send(f"You said: {message['text']}", as_="example")
            await agent.set("idle")


asyncio.run(main())
