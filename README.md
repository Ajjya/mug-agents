# mug-agents

_Front page to come._

## Documentation

- [Setup](docs/setup.md): requirements, running, the environment table, health, the model ladder, tests
- [Mail](docs/mail.md): the two labels, transports, triage, linking, the golden set, tasks from mail
- [The record](docs/record.md): the event record, expenses, the provenance ledger, retractions, bank details
- [Intake](docs/intake.md): Telegram, the page, file staging, the relay
- [Outputs](docs/outputs.md): produced to published, the deck
- [The daily run](docs/daily.md): the daily run, launchd, status, what happens after a restart
- [Agents](docs/agents.md): planner, approvals, retrieval, speakers
- [Design](docs/design.md): where a change is documented, the design notes
- [Data handling](docs/data-handling.md): what leaves the machine

## Post examples

`private/posts/` holds the organiser's own posts, which a chat reads to write the next one:
`announcement/`, `speaker/`, `thanks/` and `not-like-this/` ([Outputs](docs/outputs.md#post-examples)).

Git ignores everything under `private/`: a clone has none of these files, and git does not back them up. **Do not treat
the folder as the only copy.** The posts themselves are on LinkedIn, and can be copied from there again.

## License

[MIT](LICENSE)
