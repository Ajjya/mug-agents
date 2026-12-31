import { parseArgs } from 'node:util';
import type { Db } from 'mongodb';
import { isEntityId } from '../src/domain/common.js';
import { DeckError } from '../src/deck/deck-tool.js';
import { eventSlides } from '../src/deck/deck-slides.js';
import { DeckService, renderSlides } from '../src/deck/deck.service.js';
import { EventAdmin, EventAdminError } from '../src/events/event-admin.js';
import { recordContextLoader } from '../src/events/record-context.js';
import { MONGO_DB } from '../src/mongo/tokens.js';
import { EVENTS_REPOSITORY, type EventsRepository } from '../src/repositories/events.repository.js';
import {
  ORGANISATIONS_REPOSITORY,
  type OrganisationsRepository,
} from '../src/repositories/organisations.repository.js';
import {
  SPEAKERS_REPOSITORY,
  type SpeakersRepository,
} from '../src/repositories/speakers.repository.js';
import { runCli } from './cli.js';

const USAGE = `Usage: npm run deck -- <command>

The event deck (M12), built from the MongoDB design kit and the record. No model, no network.

  build <eventId> [--out <folder>] [--overwrite]
                      deck.pptx in the event's own folder under the assets root (DECK_OUTPUT_DIR, or --out). No images.
                      Rebuilt whole every time. Stops if a file there is not as the generator left it; --overwrite
                      rebuilds over it and keeps a copy in private/deck/replaced/
  slides <eventId>    the images of the deck as it is now, your own edits included, in private/deck/slides/. A post made
                      from the page's address has them made by itself
  check <eventId>     what each slide is blocked on, titles measured. Writes nothing
  fonts               the kit's own fonts, extracted to private/deck/fonts/
  prove               renders known strings and compares their width with the font metrics. Images are made only while
                      this holds; slides runs it by itself when the kit, LibreOffice or the tool has changed`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    overwrite: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
const [command, target] = positionals;

runCli(
  async (app, config) => {
    const usage = (): number => {
      console.error(USAGE);
      return 2;
    };
    if (values.help || !command) return usage();
    const deck = new DeckService(config);
    if (command === 'fonts') {
      for (const f of await deck.fonts()) console.log(f);
      return 0;
    }
    if (command === 'prove') {
      const r = await deck.proof(true);
      for (const l of r.lines) console.log(l);
      console.log(
        r.ok
          ? "LibreOffice draws the kit's fonts as measured: images can be made."
          : "LibreOffice does NOT draw the kit's fonts as measured: no image will be made.",
      );
      return r.ok ? 0 : 1;
    }
    if (!['build', 'check', 'slides'].includes(command) || !target || !isEntityId(target))
      return usage();
    const event = await new EventAdmin(
      app.get<EventsRepository>(EVENTS_REPOSITORY, { strict: false }),
      config.EVENT_TIME_ZONE,
    ).find(target);
    const ctx = await recordContextLoader(
      app.get<Db>(MONGO_DB, { strict: false }),
      config,
      app.get<OrganisationsRepository>(ORGANISATIONS_REPOSITORY, { strict: false }),
      app.get<SpeakersRepository>(SPEAKERS_REPOSITORY, { strict: false }),
      process.cwd(),
    )(event);
    console.log(`${event.title} (${event._id})\n`);
    if (command === 'check') {
      for (const l of renderSlides(await deck.check(ctx))) console.log(l);
      return 0;
    }
    if (command === 'slides') {
      const s = await eventSlides(ctx, config, process.cwd());
      if (s.problem !== null) {
        console.error(s.problem);
        return 1;
      }
      for (const i of s.images)
        console.log(`${i.path}${i.ready ? '' : `\n  NOT ready to publish: ${i.why ?? ''}`}`);
      if (s.deck)
        console.log(
          `\nFrom ${s.deck.by === 'build' ? 'the deck as it was built' : 'the deck as edited by hand'}, saved ${s.deck.modifiedAt}, SHA-256 ${s.deck.sha256}`,
        );
      return 0;
    }
    const r = await deck.build(ctx, {
      ...(values.out ? { out: values.out } : {}),
      ...(values.overwrite ? { overwrite: true } : {}),
    });
    console.log(`${r.deck}${r.changed ? '' : ' (unchanged)'}`);
    for (const k of r.kept) console.log(`Kept a copy of what was there: ${k}`);
    for (const n of r.notes) console.log(n);
    console.log('');
    for (const l of renderSlides(r.slides)) console.log(l);
    const lost = deck.readBack(r);
    for (const l of lost) console.error(l);
    return lost.length > 0 ? 1 : 0;
  },
  (err) => {
    if (err instanceof DeckError || err instanceof EventAdminError) {
      console.error(err.message);
      return 1;
    }
    return undefined;
  },
);
