# AgentComputer's SDK

The TypeScript client of [AgentComputer](https://github.com/uniac-ai/AgentComputer). It makes and attaches computers for agents, runs commands, reads and writes files, and gives an MCP client a computer's address and token. [AgentComputer's README](https://github.com/uniac-ai/AgentComputer#sdk) says how to use it. The API it speaks is [`packages/contract/openapi.yaml`](https://github.com/uniac-ai/AgentComputer/blob/main/packages/contract/openapi.yaml).

`npm install @agentorg/computer-sdk@next` installs it: one file of its own, `dist/sdk.js`, with its types in `dist/types`. The service's package, `@agentorg/computer`, exports the same file at the same version, and is released with it. The repository's `npm run build` bundles it from `src/sdk.ts` and what that imports.

## The connector

The package also carries the computer connector, which joins an AgentOrg coordinator as the Actor "Computers" and answers its contracts for this machine's and a service's computers, and web search through Exa:

- `@agentorg/computer-sdk/connector` exports `startComputerProvider`, to run it in a program's own process;
- `agentcomputer-connector --hub <ws://address> --identity <file> --dir <folder>` runs it as a process of its own. The identity file holds the Actor's `actorId` and `credential`; the credential is never an argument.

The connector takes AgentOrg's contracts from `@agentorg/sdk`, and zod, both pinned exactly as this package's dependencies; the SDK's own entry uses neither.
