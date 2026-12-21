# The models quotapus serves

Two things tell a program which models quotapus serves: the route that answers the question at
runtime, and the room plan of a batch task whose model left the configuration.

## 1. The route `GET /v1/models`

A program that asks quotapus which models it serves gets the models of the configuration that
serves at the moment of the question (SRQ-QTP-013):

```bash
curl -s http://127.0.0.1:8791/v1/models
```

```json
{
  "object": "list",
  "data": [
    { "id": "minimax-m3.1-flash", "object": "model", "owned_by": "quotapus" },
    { "id": "MiniMax-M4", "object": "model", "owned_by": "quotapus" }
  ]
}
```

The answer is read from the configuration that serves now, not from the one that served when the
process started: the configuration is read again while quotapus runs (SRQ-QTP-010), so the next
answer lists the models of the changed configuration. A model that left the configuration is gone
from the answer at once, and a model that came back is in it at once.

The route never fails and never calls the provider: it reads the configuration alone.

The entry of quotapus in the registry of the tools (`cmoniq-tools.json`) names the same models
(SRQ-QTP-015). The registry is the fallback for the tools that ask while quotapus does not
answer; the route is the answer of quotapus itself.

## 2. The room plan of a task whose model is not allowed (quotapus Pro)

When the optional `@cmoniq/cmoniq-quotapus-pro` extension is installed alongside `quotapus` Free Core,
the planning of the batch tasks runs every 15 minutes and writes the room plan of every open
batch task of rattorney. A task whose model the configuration does not allow gets the plan
`unknown`, and its reason names the model (SRQ-QTP-014):

```json
{
  "kind": "unknown",
  "reason": "the model \"another-model\" is not in the configuration of quotapus; quotapus allows: minimax-m3.1-flash, MiniMax-M4",
  "writtenAt": "2026-12-13T12:00:00.000Z"
}
```

The reason names the model of the task and the models quotapus allows. The plan has no kind
of its own: rattorney holds back a task of every plan that is not `windows`, so the task waits
either way, and the reason is what tells the developer that the model is gone.

| Plan | When |
|---|---|
| `windows` | the task fits into the windows of the room that is left |
| `next-week` | the task does not fit into the room that is left before the reset of the week |
| `unknown` | the room cannot be read, or the model of the task is not in the configuration of quotapus: the reason says which |

The models are read at every planning, so a model that comes back into the configuration gets
`windows` again in the next plan — no restart of quotapus and no new task.
