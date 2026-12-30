import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MaterialError, storeOrganisationLogo } from '../../src/events/material.js';
import { declareWrite } from '../../src/record/provenance.js';
import { MongoOrganisationsRepository } from '../../src/repositories/organisations.repository.js';
import { ignoredTmpDir } from '../support/ignored-tmp.js';
import { openTestMongo, type TestMongo } from '../support/mongo-test.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const TYPED = {
  via: 'typed',
  source: { kind: 'typed', command: 'npm run events -- organisation-logo <id>' },
} as const;
let mongo: TestMongo;
beforeAll(async () => {
  mongo = await openTestMongo();
});
afterAll(async () => {
  await mongo.close();
});

describe('M12: an organisation has a logo, a file the organiser gave', () => {
  it('is copied under private/, stored, and read back; a second one leaves the first file', async () => {
    const root = dirname(ignoredTmpDir('logo-'));
    const given = join(root, 'given.png');
    writeFileSync(given, PNG);
    const orgs = new MongoOrganisationsRepository(mongo.db);
    const org = await declareWrite(TYPED, () =>
      orgs.insert({ name: 'Sprocket User Group', kind: 'user_group', contacts: [], history: [] }),
    );
    const first = storeOrganisationLogo(org._id, 'mainSlide', given, {
      root,
      now: new Date('2027-01-01'),
    });
    const logo = { path: first.path, addedAt: '2027-01-01T00:00:00.000Z' };
    await declareWrite(TYPED, () =>
      orgs.updateById(org._id, { logos: { mainSlide: logo } }, org.version),
    );
    expect((await orgs.findById(org._id))?.logos?.mainSlide).toEqual(logo);
    expect(first.path).toMatch(
      new RegExp(`^private/organisations/${org._id}/logo-for-main-slide-.*\\.png$`),
    );
    const second = storeOrganisationLogo(org._id, 'mainSlide', given, {
      root,
      now: new Date('2027-01-02'),
    });
    expect(second.path).not.toBe(first.path);
    expect(readFileSync(join(root, first.path)).equals(PNG)).toBe(true);
  });
  it('an SVG never goes on a slide as it is: refused, by its contents', () => {
    const root = dirname(ignoredTmpDir('logo-'));
    const svg = join(root, 'logo.png');
    writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(() => storeOrganisationLogo('b'.repeat(24), 'mainSlide', svg, { root })).toThrow(
      MaterialError,
    );
  });
});
