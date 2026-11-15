# Headless Pi web playground

A disposable local client of the public Headless Pi SDK. The browser uses a small Node HTTP adapter. It does not open Headless Pi's databases or require the CLI package.

From the repository root:

```sh
hpi daemon start
hpi auth login openai
npm run web
```

Open **http://127.0.0.1:4310**. Set `PORT` to use another local port. The server binds only to loopback and rejects cross-origin API requests. It trusts local users of the machine. Keep it local rather than exposing it through a tunnel or reverse proxy.

Select a harness and conversation, or use the `+` buttons to create them. New harnesses need an absolute project directory. New conversations need a `provider/model` available to your credentials. You can also start, stop, restart, and destroy harnesses; create forks; compact context; and abort conversation work. Destruction requires typing the target ID. Destroy preserves project files and shared credentials.

The chat connects before enabling Send. Activity includes User and Assistant messages, thinking, paired tool calls/results, images, and errors, including messages sent by other clients. Thinking and tool details expand on click. Ctrl+Enter or Command+Enter sends. Busy conversations queue follow-ups by default; the delivery menu also supports steering and rejection.

The view keeps at most 250 display items or approximately 8 MiB of payload in browser memory. It clears on selection changes and refresh. Oversized activities display a notice. Conversation selection loads retained history and follows new activity. Disconnections stop the stream explicitly; Reconnect resumes after the last rendered cursor. Stopped harnesses show a finite history snapshot. Closing the browser or web server does not abort accepted agent work. Provider authentication stays in the CLI, and credentials stay in the daemon.

For an isolated demo without credentials or provider charges:

```sh
npm run web:demo
```

Open **http://127.0.0.1:4311**. The demo uses a real SDK/ZeroMQ daemon with a deterministic faux model, temporary state, and temporary projects. Its console prints an extra project path for testing harness creation. Use `faux/faux-1` for new conversations. Ctrl+C closes the demo and removes its temporary data. The demo does not change your running Headless Pi daemon.
