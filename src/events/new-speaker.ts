import type { Speaker } from '../domain/speaker.schema.js';
import type { SpeakersRepository } from '../repositories/speakers.repository.js';

/**
 * M5: the one way the event record creates a PERSON: from a name and, where the text had one, a LinkedIn URL, after the
 * organiser confirmed it separately. Always with no address (`emails: []`): an address is never produced here, by a
 * model or otherwise (test/unit/speaker-emails-writers.test.ts lists this file for exactly that reason).
 */
export async function createSpeakerFromName(
  speakers: SpeakersRepository,
  name: string,
  linkedin?: string,
): Promise<Speaker> {
  return await speakers.insert({
    name,
    emails: [],
    handles: linkedin ? { linkedin } : {},
    topics: [],
    links: {},
    perEvent: [],
  });
}
