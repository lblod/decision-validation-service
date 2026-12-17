import { describe, expect, test, vi } from 'vitest';
import rdf from 'rdf-ext';

/*
 * validateDocumentType wraps the shape lookup + the library's validatePublication
 * and minimizes the result into what is stored. These tests mock the library
 * so the minimizing is exercised in isolation, using realistic
 * ValidatedPublication fixtures.
 */
const validatePublication = vi.fn();

// Mirrors the library's serializeRdfDataset closely enough for the tests: the
// report's SHACL dataset turned into Turtle text.
const serializeRdfDataset = vi.fn(
  async (dataset: Iterable<import('n3').Quad>) => {
    const { Writer } = await import('n3');
    const writer = new Writer({ format: 'text/turtle' });
    writer.addQuads(Array.from(dataset));
    return new Promise<string>((resolve, reject) => {
      writer.end((error: unknown, result: string) => {
        if (error) {
          reject(error);
        } else {
          resolve(result);
        }
      });
    });
  },
);

vi.mock('@lblod/lib-decision-validation', () => ({
  fetchDocument: vi.fn(),
  getBlueprintOfDocumentType: vi.fn(async () => []),
  getExampleOfDocumentType: vi.fn(() => []),
  serializeRdfDataset: (dataset: Iterable<import('n3').Quad>) =>
    serializeRdfDataset(dataset),
  validatePublication: (...args: unknown[]) => validatePublication(...args),
}));

const {
  validateDocumentType,
  minimizeResult,
  maturityLevelScores,
  sparqlConstraints,
} = await import('../lib/validation');
const { getBlueprintOfDocumentType } =
  await import('@lblod/lib-decision-validation');

const DOCUMENT = 'http://xmlns.com/foaf/0.1/Document';

function documentCollection(objects: unknown[], count = objects.length) {
  return {
    classURI: DOCUMENT,
    className: 'Document',
    count,
    objects,
  };
}

function property(overrides: Record<string, unknown> = {}) {
  return {
    name: 'documenttype',
    description: '',
    path: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
    value: ['value'],
    minCount: 1,
    actualCount: 1,
    valid: true,
    sparqlValidationResults: [],
    ...overrides,
  };
}

function object(
  uri: string,
  properties: unknown[],
  overrides: Record<string, unknown> = {},
) {
  return {
    uri,
    class: DOCUMENT,
    className: 'Document',
    totalCount: properties.length,
    properties,
    ...overrides,
  };
}

describe('validateDocumentType', () => {
  test('uses the shape of the requested document type', async () => {
    validatePublication.mockResolvedValue({
      classes: [],
      maturity: 'Niveau 0',
    });
    await validateDocumentType([], 'Notulen');
    const lib = await import('@lblod/lib-decision-validation');
    expect(lib.getBlueprintOfDocumentType).toHaveBeenCalledWith('Notulen');
  });

  test('reports a missing property with the message the tool shows', async () => {
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          object('http://example.org/doc', [
            // The library's placeholder value for a property it found no value for.
            property({
              name: 'publicatiedatum',
              value: ['Waarde niet gevonden'],
              actualCount: 0,
              valid: false,
            }),
          ]),
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { minimizedResult } = await validateDocumentType([], 'Agenda');
    expect(minimizedResult.errors).toEqual([
      {
        message: 'Waarde niet gevonden',
        url: '#validationBlock-1-1',
        rule: `${DOCUMENT} http://www.w3.org/1999/02/22-rdf-syntax-ns#type`,
      },
    ]);
  });

  test('reports a blank value as empty', async () => {
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          object('http://example.org/doc', [
            property({
              name: 'title',
              value: ['   '],
              actualCount: 1,
              valid: false,
            }),
          ]),
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { minimizedResult } = await validateDocumentType([], 'Agenda');
    expect(minimizedResult.errors.map((error) => error.message)).toEqual([
      'Waarde mag niet leeg zijn',
    ]);
  });

  test('passes the fetch timeout to the library', async () => {
    validatePublication.mockResolvedValue({
      classes: [],
      maturity: 'Niveau 0',
    });

    await validateDocumentType([], 'Agenda', { fetchTimeoutMs: 30_000 });

    // The library dereferences LBLOD URIs itself; it has to be bounded too.
    expect(validatePublication.mock.lastCall?.[4]?.fetchTimeout).toBe(30_000);
  });

  test('returns the raw res and the minimized result, nothing else', async () => {
    const res = { classes: [], maturity: 'Niveau 0' };
    validatePublication.mockResolvedValue(res);
    const report = await validateDocumentType([], 'Agenda', {
      includeExamples: true,
    });
    expect(Object.keys(report).sort()).toEqual(['minimizedResult', 'res']);
    expect(report.res.classes).toBe(res.classes);
  });

  test('returns the SHACL report as Turtle when shapes are requested', async () => {
    const dataset = rdf.dataset([
      rdf.quad(
        rdf.namedNode('http://example.org/report'),
        rdf.namedNode('http://www.w3.org/ns/shacl#conforms'),
        rdf.literal('false'),
      ),
    ]);
    validatePublication.mockResolvedValue({
      classes: [],
      maturity: 'Niveau 0',
      shaclReport: dataset,
    });

    const { res } = await validateDocumentType([], 'Agenda', {
      includeShapes: true,
    });
    // Not the dataset's internal JSON form.
    expect(res.shaclReport).toContain('<http://www.w3.org/ns/shacl#conforms>');
    expect(res.shaclReport).toContain('false');
  });

  test('asks the library for the SHACL report only when requested', async () => {
    validatePublication.mockResolvedValue({
      classes: [],
      maturity: 'Niveau 0',
    });

    await validateDocumentType([], 'Agenda');
    // Not requested: the library must not build the SHACL dataset.
    const defaultOptions = validatePublication.mock.lastCall?.[4];
    expect(defaultOptions?.includeRdfReport).toBeFalsy();

    await validateDocumentType([], 'Agenda', { includeShapes: true });
    const shapeOptions = validatePublication.mock.lastCall?.[4];
    expect(shapeOptions?.includeRdfReport).toBe(true);
  });

  test('drops the property examples by default', async () => {
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          object('http://example.org/doc', [
            property({ name: 'title', example: '<p>Title</p>' }),
            property({
              name: 'agendapunt',
              value: [
                {
                  ...object('http://example.org/agendapunt', [
                    property({ name: 'title', example: '<p>Nested</p>' }),
                  ]),
                },
              ],
            }),
          ]),
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { res } = await validateDocumentType([], 'Agenda');
    const [object0] = res.classes[0].objects;
    expect(object0.properties[0]).not.toHaveProperty('example');
    const [nested] = object0.properties[1].value as any[];
    expect(nested.properties[0]).not.toHaveProperty('example');
    expect(nested.properties[0].name).toBe('title');
  });

  test('keeps the property examples when requested', async () => {
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          object('http://example.org/doc', [
            property({ name: 'title', example: '<p>Title</p>' }),
          ]),
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { res } = await validateDocumentType([], 'Agenda', {
      includeExamples: true,
    });
    expect(res.classes[0].objects[0].properties[0]).toHaveProperty(
      'example',
      '<p>Title</p>',
    );
  });
});

/*
 * The minimized is what gets stored. Its fragments must point at the blocks
 * frontend-validation-tool renders for the full result, so these fixtures
 * spell out the class/subject/property/value positions they expect.
 */
const BESLUIT = 'http://data.vlaanderen.be/ns/besluit#';
const ZITTING = `${BESLUIT}Zitting`;
const AGENDAPUNT = `${BESLUIT}Agendapunt`;
const MANDATARIS = 'http://data.vlaanderen.be/ns/mandaat#Mandataris';
const SHAPES = 'https://data.vlaanderen.be/shacl/besluit-publicatie#';

function subject(
  uri: string,
  classURI: string,
  properties: unknown[],
  overrides: Record<string, unknown> = {},
) {
  return {
    uri,
    class: classURI,
    className: classURI.split('#')[1],
    totalCount: properties.length,
    properties,
    ...overrides,
  };
}

function collection(classURI: string, objects: unknown[]) {
  return {
    classURI,
    className: classURI.split('#')[1],
    count: objects.length,
    objects,
  };
}

function shaped(name: string, overrides: Record<string, unknown> = {}) {
  return property({
    name,
    path: `http://example.org/${name}`,
    usedShape: `${SHAPES}${name}`,
    maturityLevel: 'Niveau 1',
    ...overrides,
  });
}

const agendapunt1 = subject('http://example.org/ap/1', AGENDAPUNT, [
  shaped('beschrijving', { minCount: 0, actualCount: 0, value: [] }),
  shaped('titel'),
]);
const agendapunt2 = subject('http://example.org/ap/2', AGENDAPUNT, [
  shaped('beschrijving', { minCount: 0, actualCount: 0, value: [] }),
  shaped('titel', { valid: false, actualCount: 0, value: [] }),
]);
const mandataris = subject('http://example.org/mandataris/1', MANDATARIS, [
  shaped('isBestuurlijkeAliasVan', { maturityLevel: 'Niveau 2' }),
]);
// The zitting is the only subject of its class, so the tool shows it in place
// of the class: its properties are C-P, without an object index.
const zitting = subject('http://example.org/zitting', ZITTING, [
  shaped('behandelt', {
    value: [agendapunt1, agendapunt2],
    actualCount: 2,
    maturityLevel: undefined,
  }),
  shaped('heeftAanwezigeBijStart', {
    value: ['a literal first', mandataris, mandataris],
    actualCount: 3,
  }),
]);

function zittingResult(extra: Record<string, unknown> = {}) {
  return {
    classes: [
      collection(ZITTING, [zitting]),
      collection(AGENDAPUNT, [agendapunt1, agendapunt2]),
    ],
    maturity: 'Niveau 1',
    ...extra,
  } as any;
}

describe('minimizeResult', () => {
  test('lists every valid occurrence with the fragment of its block', () => {
    const minimized = minimizeResult(zittingResult(), 'Notulen');

    expect(minimized.documentType).toBe('Notulen');
    expect(minimized.maturity).toBe('Niveau 1');
    expect(minimized.valid).toEqual([
      // The zitting (single subject of class 1): C-P.
      { rule: `${SHAPES}behandelt`, url: '#validationBlock-1-1' },
      { rule: `${SHAPES}heeftAanwezigeBijStart`, url: '#validationBlock-1-2' },
      // The mandataris is only reachable as a value: its block is nested under
      // the property, at the value's position (the literal counts too).
      {
        rule: `${SHAPES}isBestuurlijkeAliasVan`,
        url: '#validationBlock-1-2-2-1',
      },
      // Agendapunten (class 2 holds two subjects): C-O-P.
      { rule: `${SHAPES}titel`, url: '#validationBlock-2-1-2' },
    ]);
  });

  test('lists every error occurrence at its own block', () => {
    const minimized = minimizeResult(zittingResult(), 'Notulen');

    expect(minimized.errors).toEqual([
      {
        message: 'Waarde mag niet leeg zijn',
        url: '#validationBlock-2-2-2',
        rule: `${SHAPES}titel`,
      },
    ]);
  });

  test('lists a top-level subject once, at its own block, even when nested elsewhere', () => {
    const minimized = minimizeResult(zittingResult(), 'Notulen');

    // agendapunt 2 is nested under the zitting and listed in its own class;
    // its titel error appears once, at the class block.
    const titelUrls = [...minimized.valid, ...minimized.errors]
      .filter((entry) => entry.rule === `${SHAPES}titel`)
      .map((entry) => entry.url);
    expect(titelUrls).toEqual([
      '#validationBlock-2-1-2',
      '#validationBlock-2-2-2',
    ]);
    // The mandataris appears twice as a value but is listed once.
    expect(
      minimized.valid.filter(
        (entry) => entry.rule === `${SHAPES}isBestuurlijkeAliasVan`,
      ),
    ).toHaveLength(1);
  });

  test('describes every shape once, including an optional one without a value', () => {
    const minimized = minimizeResult(zittingResult(), 'Notulen');

    expect(minimized.rules[`${SHAPES}beschrijving`]).toEqual({
      class: AGENDAPUNT,
      className: 'Agendapunt',
      property: 'beschrijving',
      path: 'http://example.org/beschrijving',
      maturityLevel: 'Niveau 1',
    });
    // Valid without a value: neither a valid occurrence nor an error.
    const entries = [...minimized.valid, ...minimized.errors];
    expect(entries.some((e) => e.rule === `${SHAPES}beschrijving`)).toBe(false);
    // No maturity level on the property: none on the shape either.
    expect(minimized.rules[`${SHAPES}behandelt`]).not.toHaveProperty(
      'maturityLevel',
    );
  });

  test('keys a blank-node shape by class and path', () => {
    const res = {
      classes: [
        collection(AGENDAPUNT, [
          subject('http://example.org/ap/1', AGENDAPUNT, [
            property({ name: 'titel', path: 'http://example.org/titel' }),
          ]),
        ]),
      ],
      maturity: 'Niveau 1',
    } as any;

    const minimized = minimizeResult(res, 'Agenda');

    const key = `${AGENDAPUNT} http://example.org/titel`;
    expect(Object.keys(minimized.rules)).toEqual([key]);
    expect(minimized.valid).toEqual([
      { rule: key, url: '#validationBlock-1-1' },
    ]);
  });

  test('lists SPARQL results on a property and on a subject, one per message', () => {
    const res = {
      classes: [
        collection(AGENDAPUNT, [
          subject(
            'http://example.org/ap/1',
            AGENDAPUNT,
            [
              shaped('titel', {
                sparqlValidationResults: [
                  { resultMessage: 'te kort', maturityLevel: 'Niveau 2' },
                  { resultMessage: 'geen hoofdletter' },
                ],
              }),
            ],
            {
              usedShape: `${SHAPES}AgendapuntShape`,
              sparqlValidationResults: [{ resultMessage: 'geen zitting' }],
            },
          ),
        ]),
      ],
      maturity: 'Niveau 1',
    } as any;

    const minimized = minimizeResult(res, 'Agenda');

    expect(minimized.errors).toEqual([
      {
        message: 'geen zitting',
        url: '#validationBlock-1',
        class: AGENDAPUNT,
      },
      {
        message: 'te kort',
        url: '#validationBlock-1-1',
        rule: `${SHAPES}titel`,
        maturityLevel: 'Niveau 2',
      },
      {
        message: 'geen hoofdletter',
        url: '#validationBlock-1-1',
        rule: `${SHAPES}titel`,
      },
    ]);
    // A property with SPARQL results is not a valid occurrence.
    expect(minimized.valid).toEqual([]);
  });

  test('leaves out the errors of a Document class that holds a conform document', () => {
    const res = {
      classes: [
        documentCollection([
          object('http://example.org/doc/1', [property()], { validCount: 1 }),
          object('http://example.org/doc/2', [property({ valid: false })], {
            validCount: 0,
          }),
        ]),
      ],
      maturity: 'Niveau 1',
    } as any;

    const minimized = minimizeResult(res, 'Notulen');

    expect(minimized.errors).toEqual([]);
    expect(minimized.valid.map((entry) => entry.url)).toEqual([
      '#validationBlock-1-1-1',
    ]);
  });

  test('lists the valid occurrences and shapes of a nested-only subject, but not its errors, like the tool error list', () => {
    const nested = subject('http://example.org/zitting', ZITTING, [
      shaped('geplandeStart', { valid: false, actualCount: 0, value: [] }),
      shaped('locatie'),
    ]);
    const res = {
      classes: [
        collection(AGENDAPUNT, [
          subject('http://example.org/ap/1', AGENDAPUNT, [
            shaped('zitting', { value: [nested], maturityLevel: undefined }),
          ]),
        ]),
      ],
      maturity: 'Niveau 1',
    } as any;

    const minimized = minimizeResult(res, 'Notulen');

    expect(minimized.errors).toEqual([]);
    expect(minimized.valid).toEqual([
      { rule: `${SHAPES}zitting`, url: '#validationBlock-1-1' },
      { rule: `${SHAPES}locatie`, url: '#validationBlock-1-1-1-2' },
    ]);
    // Its failing shape is still described, so it counts as a rule.
    expect(minimized.rules).toHaveProperty(`${SHAPES}geplandeStart`);
  });

  test('lists a missing class or unused optional property once, not also as the library copies it onto the class', () => {
    const STEMMING = `${BESLUIT}Stemming`;
    const result = zittingResult({
      maturityLevelReport: {
        foundMaturity: 'Niveau 0',
        maturityLevel1Report: {
          maturityLevel: 'Niveau 1',
          missingClasses: [STEMMING],
          missingOptionalProperties: [
            {
              targetClass: AGENDAPUNT,
              path: 'http://example.org/beschrijving',
            },
          ],
          invalidProperties: [],
        },
      },
    });
    result.classes[1].sparqlValidationResults = [
      {
        resultMessage: `Maturiteitslevel 1: optionele eigenschap http://example.org/beschrijving van klasse ${AGENDAPUNT} wordt niet minstens 1 keer gebruikt.`,
      },
    ];
    result.classes.push({
      ...collection(STEMMING, []),
      sparqlValidationResults: [
        { resultMessage: `Maturiteitslevel 1: klasse ${STEMMING} ontbreekt.` },
      ],
    });

    const minimized = minimizeResult(result, 'Notulen');

    expect(minimized.errors.slice(1)).toEqual([
      {
        message: 'Klasse niet gevonden',
        url: '#validationBlock-3',
        class: STEMMING,
        maturityLevel: 'Niveau 1',
      },
      {
        message: 'Optionele eigenschap werd nergens gebruikt.',
        url: '#validationBlock-2',
        rule: `${SHAPES}beschrijving`,
        class: AGENDAPUNT,
        path: 'http://example.org/beschrijving',
        maturityLevel: 'Niveau 1',
      },
    ]);
  });

  test('adds the maturity-level errors with their level', () => {
    const minimized = minimizeResult(
      zittingResult({
        maturityLevelReport: {
          foundMaturity: 'Niveau 1',
          maturityLevel2Report: {
            maturityLevel: 'Niveau 2',
            missingClasses: [`${BESLUIT}Stemming`],
            missingOptionalProperties: [
              {
                targetClass: AGENDAPUNT,
                path: 'http://example.org/beschrijving',
              },
            ],
            invalidProperties: [],
            mandatarissenThatAreNotDereferenced: ['http://example.org/m/x'],
          },
        },
      }),
      'Notulen',
    );

    // Stemming has no block in the result, so, as in the tool, its missing
    // class is not listed.
    expect(minimized.errors.slice(1)).toEqual([
      // An unused optional property names the shape listed for it.
      {
        message: 'Optionele eigenschap werd nergens gebruikt.',
        url: '#validationBlock-2',
        rule: `${SHAPES}beschrijving`,
        class: AGENDAPUNT,
        path: 'http://example.org/beschrijving',
        maturityLevel: 'Niveau 2',
      },
      {
        message:
          'http://example.org/m/x is geen correcte URI uit de mandatendatabank.',
        maturityLevel: 'Niveau 2',
      },
    ]);
  });

  test('names the invalid values of a property as text in one error, a nested subject by its URI', () => {
    const document = subject('http://example.org/doc', DOCUMENT, []);
    const res = {
      classes: [
        collection(AGENDAPUNT, [
          subject('http://example.org/ap/1', AGENDAPUNT, [
            shaped('inhoud', {
              valid: false,
              value: [document, 'not a date'],
              actualCount: 2,
              maxCount: 2,
            }),
            shaped('titel', {
              valid: false,
              value: ['a', 'b'],
              actualCount: 2,
              maxCount: 1,
            }),
          ]),
        ]),
      ],
      maturity: 'Niveau 1',
    } as any;

    const minimized = minimizeResult(res, 'Notulen');

    expect(minimized.errors).toEqual([
      // One error per property, as the tool counts it.
      {
        message: 'Ongeldige waarde',
        values: ['http://example.org/doc', 'not a date'],
        url: '#validationBlock-1-1',
        rule: `${SHAPES}inhoud`,
      },
      // A count error keeps its fixed message and names no value.
      {
        message: 'Bevat te veel waardes.',
        url: '#validationBlock-1-2',
        rule: `${SHAPES}titel`,
      },
    ]);
  });

  test('is returned by validateDocumentType', async () => {
    validatePublication.mockResolvedValue(zittingResult());

    const report = await validateDocumentType([], 'Notulen');

    expect(report.minimizedResult.valid).toHaveLength(4);
    expect(report.minimizedResult.errors).toHaveLength(1);
  });
});

const STEMMING = `${BESLUIT}Stemming`;
const VOORSTANDER = `${BESLUIT}heeftVoorstander`;
const NO_URI_MESSAGE =
  'Er zijn mandatarissen gedetecteerd die geen URI hebben.';
const VOORSTANDER_MESSAGE =
  'Aantal mandatarissen die voorstander zijn komt niet overeen.';
const CONSTRAINTS = {
  [`${SHAPES}StemmingShape-sparql-1`]: {
    shape: `${SHAPES}StemmingShape`,
    class: STEMMING,
    className: 'Stemming',
    maturityLevel: 'Niveau 2',
    message: NO_URI_MESSAGE,
  },
  [`${SHAPES}voorstander-sparql-1`]: {
    shape: `${SHAPES}voorstander`,
    class: STEMMING,
    className: 'Stemming',
    path: VOORSTANDER,
    maturityLevel: 'Niveau 2',
    message: VOORSTANDER_MESSAGE,
  },
  // A class without subjects in the publication.
  [`${SHAPES}ZittingShape-sparql-1`]: {
    shape: `${SHAPES}ZittingShape`,
    class: ZITTING,
    className: 'Zitting',
    maturityLevel: 'Niveau 2',
    message: NO_URI_MESSAGE,
  },
};

// A Stemming, its node shape holding a Niveau 2 constraint, with a Niveau 1
// heeftVoorstander property whose shape holds another one.
function stemmingResult(
  voorstander: Record<string, unknown> = {},
  stemmingResults: unknown[] = [],
) {
  return {
    classes: [
      collection(STEMMING, [
        subject(
          'http://example.org/stemming/1',
          STEMMING,
          [shaped('voorstander', { path: VOORSTANDER, ...voorstander })],
          {
            usedShape: `${SHAPES}StemmingShape`,
            sparqlValidationResults: stemmingResults,
          },
        ),
      ]),
    ],
    maturity: 'Niveau 1',
  } as any;
}

// A blueprint triple, as the library's Comunica bindings give it.
const named = (value: string) => ({ termType: 'NamedNode', value });
const blank = (value: string) => ({ termType: 'BlankNode', value });
const literal = (value: string) => ({ termType: 'Literal', value });
function triple(
  s: { termType: string; value: string },
  p: string,
  o: { termType: string; value: string },
) {
  const terms: Record<string, unknown> = { s, p: named(p), o };
  return { get: (term: string) => terms[term] } as any;
}
const SH = 'http://www.w3.org/ns/shacl#';
const LEVEL = 'http://lblod.data.gift/vocabularies/besluit/maturiteitsniveau';
const BLUEPRINT = [
  // A node shape with one constraint.
  triple(named(`${SHAPES}StemmingShape`), `${SH}targetClass`, named(STEMMING)),
  triple(named(`${SHAPES}StemmingShape`), `${SH}sparql`, blank('c1')),
  triple(blank('c1'), `${SH}message`, literal(NO_URI_MESSAGE)),
  triple(blank('c1'), LEVEL, literal('Niveau 2')),
  // A property shape of it with two constraints, one without a level.
  triple(
    named(`${SHAPES}StemmingShape`),
    `${SH}property`,
    named(`${SHAPES}voorstander`),
  ),
  triple(named(`${SHAPES}voorstander`), `${SH}path`, named(VOORSTANDER)),
  triple(named(`${SHAPES}voorstander`), `${SH}sparql`, blank('c2')),
  triple(blank('c2'), `${SH}message`, literal(VOORSTANDER_MESSAGE)),
  triple(blank('c2'), LEVEL, literal('Niveau 2')),
  triple(named(`${SHAPES}voorstander`), `${SH}sparql`, blank('c3')),
  triple(blank('c3'), `${SH}message`, literal('Aantal stemmen is negatief.')),
  // A constraint with a URI of its own.
  triple(named(`${SHAPES}ZittingShape`), `${SH}targetClass`, named(ZITTING)),
  triple(
    named(`${SHAPES}ZittingShape`),
    `${SH}sparql`,
    named(`${SHAPES}zitting-uri-check`),
  ),
  triple(
    named(`${SHAPES}zitting-uri-check`),
    `${SH}message`,
    literal(NO_URI_MESSAGE),
  ),
  triple(named(`${SHAPES}zitting-uri-check`), LEVEL, literal('Niveau 3')),
  // A property shape without a URI.
  triple(named(`${SHAPES}StemmingShape`), `${SH}property`, blank('p')),
  triple(blank('p'), `${SH}path`, named(`${BESLUIT}heeftTegenstander`)),
  triple(blank('p'), `${SH}sparql`, blank('c4')),
  triple(blank('c4'), `${SH}message`, literal('Geen URI.')),
];

describe('sparqlConstraints', () => {
  test('lists every constraint of a shape with a URI, keyed by a URI', () => {
    const constraints = sparqlConstraints(BLUEPRINT);

    expect(constraints).toEqual({
      [`${SHAPES}StemmingShape-sparql-1`]: {
        shape: `${SHAPES}StemmingShape`,
        class: STEMMING,
        className: 'Stemming',
        maturityLevel: 'Niveau 2',
        message: NO_URI_MESSAGE,
      },
      // Numbered in the order of their messages; the class is the one of the
      // node shape holding the property shape.
      [`${SHAPES}voorstander-sparql-1`]: {
        shape: `${SHAPES}voorstander`,
        class: STEMMING,
        className: 'Stemming',
        path: VOORSTANDER,
        maturityLevel: 'Niveau 2',
        message: VOORSTANDER_MESSAGE,
      },
      [`${SHAPES}voorstander-sparql-2`]: {
        shape: `${SHAPES}voorstander`,
        class: STEMMING,
        className: 'Stemming',
        path: VOORSTANDER,
        message: 'Aantal stemmen is negatief.',
      },
      // A constraint with a URI is keyed by it.
      [`${SHAPES}zitting-uri-check`]: {
        shape: `${SHAPES}ZittingShape`,
        class: ZITTING,
        className: 'Zitting',
        maturityLevel: 'Niveau 3',
        message: NO_URI_MESSAGE,
      },
    });
    Object.keys(constraints).forEach((key) => {
      expect(() => new URL(key)).not.toThrow();
    });
  });
});

describe('minimizeResult with SPARQL constraints', () => {
  test('names only the constraint an error comes from, found by its shape and message', () => {
    const minimized = minimizeResult(
      stemmingResult(
        {
          sparqlValidationResults: [
            { resultMessage: VOORSTANDER_MESSAGE, maturityLevel: 'Niveau 2' },
            { resultMessage: 'andere', maturityLevel: 'Niveau 2' },
          ],
        },
        [{ resultMessage: NO_URI_MESSAGE, maturityLevel: 'Niveau 2' }],
      ),
      'Notulen',
      CONSTRAINTS,
    );

    expect(minimized.errors).toEqual([
      // The constraint holds the shape, class and level.
      {
        message: NO_URI_MESSAGE,
        url: '#validationBlock-1',
        rule: `${SHAPES}StemmingShape-sparql-1`,
      },
      {
        message: VOORSTANDER_MESSAGE,
        url: '#validationBlock-1-1',
        rule: `${SHAPES}voorstander-sparql-1`,
      },
      // No constraint of the shape has this message: named as before.
      {
        message: 'andere',
        url: '#validationBlock-1-1',
        rule: `${SHAPES}voorstander`,
        maturityLevel: 'Niveau 2',
      },
    ]);
  });

  test('lists a passing constraint as valid at the block of its subject or property', () => {
    const minimized = minimizeResult(stemmingResult(), 'Notulen', CONSTRAINTS);

    expect(minimized.valid).toEqual([
      {
        rule: `${SHAPES}StemmingShape-sparql-1`,
        url: '#validationBlock-1',
      },
      { rule: `${SHAPES}voorstander`, url: '#validationBlock-1-1' },
      {
        rule: `${SHAPES}voorstander-sparql-1`,
        url: '#validationBlock-1-1',
      },
    ]);
  });

  test('keeps the shape valid when only its constraint fails', () => {
    const minimized = minimizeResult(
      stemmingResult(
        {
          sparqlValidationResults: [
            { resultMessage: VOORSTANDER_MESSAGE, maturityLevel: 'Niveau 2' },
          ],
        },
        [{ resultMessage: NO_URI_MESSAGE, maturityLevel: 'Niveau 2' }],
      ),
      'Notulen',
      CONSTRAINTS,
    );

    expect(minimized.valid).toEqual([
      { rule: `${SHAPES}voorstander`, url: '#validationBlock-1-1' },
    ]);
  });

  test('keeps the shape out of valid on a SPARQL result without a constraint', () => {
    const minimized = minimizeResult(
      stemmingResult({
        sparqlValidationResults: [{ resultMessage: 'andere' }],
      }),
      'Notulen',
      CONSTRAINTS,
    );

    expect(minimized.valid).toEqual([
      {
        rule: `${SHAPES}StemmingShape-sparql-1`,
        url: '#validationBlock-1',
      },
      {
        rule: `${SHAPES}voorstander-sparql-1`,
        url: '#validationBlock-1-1',
      },
    ]);
  });

  test('lists a passing constraint of a property without values as valid', () => {
    const minimized = minimizeResult(
      stemmingResult({ minCount: 0, actualCount: 0, value: [] }),
      'Notulen',
      CONSTRAINTS,
    );

    expect(minimized.valid).toContainEqual({
      rule: `${SHAPES}voorstander-sparql-1`,
      url: '#validationBlock-1-1',
    });
    expect(minimized.valid).not.toContainEqual({
      rule: `${SHAPES}voorstander`,
      url: '#validationBlock-1-1',
    });
  });

  test('refers an unused optional property to its property-shape rule, not to a constraint with the same path', () => {
    const result = stemmingResult({ minCount: 0, actualCount: 0, value: [] });
    result.maturityLevelReport = {
      foundMaturity: 'Niveau 1',
      maturityLevel1Report: {
        maturityLevel: 'Niveau 1',
        missingClasses: [],
        missingOptionalProperties: [
          { targetClass: STEMMING, path: VOORSTANDER },
        ],
        invalidProperties: [],
      },
    };

    const minimized = minimizeResult(result, 'Notulen', CONSTRAINTS);

    expect(minimized.errors).toEqual([
      {
        message: 'Optionele eigenschap werd nergens gebruikt.',
        url: '#validationBlock-1',
        rule: `${SHAPES}voorstander`,
        class: STEMMING,
        path: VOORSTANDER,
        maturityLevel: 'Niveau 1',
      },
    ]);
  });

  test('lists the constraints of the listed shapes only', () => {
    const minimized = minimizeResult(stemmingResult(), 'Notulen', CONSTRAINTS);

    // No Zitting in the publication: its constraint is no rule, and has no
    // occurrences.
    // Property-shape rules first, then the constraints.
    expect(Object.keys(minimized.rules)).toEqual([
      `${SHAPES}voorstander`,
      `${SHAPES}StemmingShape-sparql-1`,
      `${SHAPES}voorstander-sparql-1`,
    ]);
    expect(
      minimized.valid.some(
        (entry) => entry.rule === `${SHAPES}ZittingShape-sparql-1`,
      ),
    ).toBe(false);
  });

  test('takes the constraints from the blueprint in validateDocumentType', async () => {
    vi.mocked(getBlueprintOfDocumentType).mockResolvedValueOnce(BLUEPRINT);
    validatePublication.mockResolvedValue(stemmingResult());

    const report = await validateDocumentType([], 'Notulen');

    expect(Object.keys(report.minimizedResult.rules)).toEqual([
      `${SHAPES}voorstander`,
      `${SHAPES}StemmingShape-sparql-1`,
      `${SHAPES}voorstander-sparql-1`,
      `${SHAPES}voorstander-sparql-2`,
    ]);
  });
});

describe('maturityLevelScores', () => {
  test('counts each shape with a level once, failing it on any error', () => {
    const minimized = minimizeResult(zittingResult(), 'Notulen');

    expect(maturityLevelScores(minimized)).toEqual({
      // beschrijving (optional, no value) and heeftAanwezigeBijStart pass;
      // titel fails on agendapunt 2. behandelt has no level.
      'Niveau 1': { rules: 3, passed: 2 },
      'Niveau 2': { rules: 1, passed: 1 },
    });
  });

  test('counts maturity-level errors without a listed shape as failed rules', () => {
    const result = zittingResult({
      maturityLevelReport: {
        foundMaturity: 'Niveau 1',
        // The library reports an unused optional property at its shape's level.
        maturityLevel1Report: {
          maturityLevel: 'Niveau 1',
          missingClasses: [],
          missingOptionalProperties: [
            {
              targetClass: AGENDAPUNT,
              path: 'http://example.org/beschrijving',
            },
          ],
          invalidProperties: [],
        },
        maturityLevel2Report: {
          maturityLevel: 'Niveau 2',
          missingClasses: [`${BESLUIT}Stemming`],
          missingOptionalProperties: [],
          invalidProperties: [],
        },
      },
    });
    result.classes.push(collection(`${BESLUIT}Stemming`, []));
    const minimized = minimizeResult(result, 'Notulen');

    expect(maturityLevelScores(minimized)).toEqual({
      // beschrijving now fails: the unused optional property names its shape.
      'Niveau 1': { rules: 3, passed: 1 },
      // isBestuurlijkeAliasVan passes; the missing class is one failed rule.
      'Niveau 2': { rules: 2, passed: 1 },
    });
  });

  test('fails a constraint, not the shape that holds it, at the constraint level', () => {
    const minimized = minimizeResult(
      stemmingResult({
        sparqlValidationResults: [
          { resultMessage: VOORSTANDER_MESSAGE, maturityLevel: 'Niveau 2' },
        ],
      }),
      'Notulen',
      CONSTRAINTS,
    );

    expect(maturityLevelScores(minimized)).toEqual({
      // The Niveau 1 voorstander shape passes: its only error is its
      // Niveau 2 constraint's.
      'Niveau 1': { rules: 1, passed: 1 },
      // The Stemming constraint passes, the voorstander constraint fails.
      'Niveau 2': { rules: 2, passed: 1 },
    });
  });

  test('counts a passing constraint as a passed rule', () => {
    const minimized = minimizeResult(stemmingResult(), 'Notulen', CONSTRAINTS);

    expect(maturityLevelScores(minimized)).toEqual({
      'Niveau 1': { rules: 1, passed: 1 },
      'Niveau 2': { rules: 2, passed: 2 },
    });
  });

  test('fails the shape on a property error without a level of its own', () => {
    const minimized = minimizeResult(
      stemmingResult({ valid: false, actualCount: 0, value: [] }),
      'Notulen',
      CONSTRAINTS,
    );

    expect(maturityLevelScores(minimized)).toEqual({
      'Niveau 1': { rules: 1, passed: 0 },
      'Niveau 2': { rules: 2, passed: 2 },
    });
  });

  test('counts an error at its own level when its shape has another level or none', () => {
    const withOtherLevel = minimizeResult(
      stemmingResult({
        sparqlValidationResults: [
          { resultMessage: 'andere', maturityLevel: 'Niveau 3' },
        ],
      }),
      'Notulen',
      CONSTRAINTS,
    );
    const withoutShapeLevel = minimizeResult(
      stemmingResult({
        maturityLevel: undefined,
        sparqlValidationResults: [
          { resultMessage: 'andere', maturityLevel: 'Niveau 3' },
          // Without any level, an error counts toward no level.
          { resultMessage: 'zonder niveau' },
        ],
      }),
      'Notulen',
      CONSTRAINTS,
    );

    expect(maturityLevelScores(withOtherLevel)).toEqual({
      'Niveau 1': { rules: 1, passed: 1 },
      'Niveau 2': { rules: 2, passed: 2 },
      'Niveau 3': { rules: 1, passed: 0 },
    });
    expect(maturityLevelScores(withoutShapeLevel)).toEqual({
      'Niveau 2': { rules: 2, passed: 2 },
      'Niveau 3': { rules: 1, passed: 0 },
    });
  });
});
