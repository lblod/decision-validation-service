import { describe, expect, test } from 'vitest';
import { getBlueprintOfDocumentType } from '@lblod/lib-decision-validation';
import { sparqlConstraints } from '../lib/validation';

/*
 * Exercises the real validation library's shape lookup (no network: the
 * blueprints ship with the package), so the three document types the service
 * promises to support are proven to resolve to actual shapes.
 */
const SHACL = 'http://www.w3.org/ns/shacl#';

function targetClasses(
  blueprint: Awaited<ReturnType<typeof getBlueprintOfDocumentType>>,
) {
  return new Set(
    blueprint
      .filter((binding) => binding.get('p')?.value === SHACL + 'targetClass')
      .map((binding) => binding.get('o')?.value)
      .filter(Boolean),
  );
}

describe('document type blueprints', () => {
  test.each([
    ['Agenda', 'http://data.vlaanderen.be/ns/besluit#Agendapunt'],
    ['Besluitenlijst', 'http://data.vlaanderen.be/ns/besluit#Besluit'],
    [
      'Notulen',
      'http://data.vlaanderen.be/ns/besluit#BehandelingVanAgendapunt',
    ],
  ] as const)(
    '%s resolves to a shape that targets %s',
    async (type, expectedClass) => {
      const blueprint = await getBlueprintOfDocumentType(type);
      expect(blueprint.length).toBeGreaterThan(0);
      expect(targetClasses(blueprint).has(expectedClass)).toBe(true);
    },
  );

  test('every blueprint also targets foaf:Document', async () => {
    for (const type of ['Agenda', 'Besluitenlijst', 'Notulen'] as const) {
      const classes = targetClasses(await getBlueprintOfDocumentType(type));
      expect(classes.has('http://xmlns.com/foaf/0.1/Document')).toBe(true);
    }
  });

  test('Notulen holds the six Niveau 2 SPARQL constraints, each keyed by a URI', async () => {
    const constraints = sparqlConstraints(
      await getBlueprintOfDocumentType('Notulen'),
    );

    const BESLUIT = 'http://data.vlaanderen.be/ns/besluit#';
    expect(
      Object.values(constraints)
        .map(({ className, path }) => `${className} ${path ?? ''}`.trim())
        .sort(),
    ).toEqual([
      'BehandelingVanAgendapunt',
      'Stemming',
      `Stemming ${BESLUIT}heeftOnthouder`,
      `Stemming ${BESLUIT}heeftTegenstander`,
      `Stemming ${BESLUIT}heeftVoorstander`,
      'Zitting',
    ]);
    Object.entries(constraints).forEach(([key, constraint]) => {
      expect(key).toBe(`${constraint.shape}-sparql-1`);
      expect(() => new URL(key)).not.toThrow();
      expect(constraint.maturityLevel).toBe('Niveau 2');
      expect(constraint.message).not.toBe('');
    });
  });

  test.each(['Agenda', 'Besluitenlijst'] as const)(
    '%s holds no SPARQL constraints',
    async (type) => {
      expect(sparqlConstraints(await getBlueprintOfDocumentType(type))).toEqual(
        {},
      );
    },
  );
});
