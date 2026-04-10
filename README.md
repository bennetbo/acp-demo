# ACP Demo Coding Agent

You can try this out in Zed by adding this to your settings:

```
"agent_servers": {
  "acp-demo-agent": {
    "type": "custom",
    "command": "node",
    "args": ["path_to_project/acp-demo/dist/agent.js"],
    "env": {},
  }
}
```
