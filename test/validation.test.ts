import { describe, expect, test, vi } from 'vitest';
import rdf from 'rdf-ext';

/*
 * validateDocumentType wraps the shape lookup + the library's validatePublication
 * and flattens the result into the frontend's `errors` list. These tests mock
 * the library so the error shaping is exercised in isolation, using realistic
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

const { validateDocumentType, minimizeResult, maturityLevelScores } =
  await import('../lib/validation');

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

  test('reports an invalid property', async () => {
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          object('http://example.org/doc', [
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

    const { errors } = await validateDocumentType([], 'Agenda');
    expect(errors).toEqual([
      {
        url: '#validationBlock-1-1',
        path: 'Document 1 > publicatiedatum ',
        messages: ['Waarde niet gevonden'],
        class: DOCUMENT,
      },
    ]);
  });

  test('reports too many values when actualCount exceeds maxCount', async () => {
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          object('http://example.org/doc', [
            property({
              name: 'title',
              value: ['a', 'b'],
              actualCount: 2,
              maxCount: 1,
              valid: false,
            }),
          ]),
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { errors } = await validateDocumentType([], 'Agenda');
    expect(errors[0].messages).toEqual(['Bevat te veel waardes.']);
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

    const { errors } = await validateDocumentType([], 'Agenda');
    expect(errors[0].messages).toEqual(['Waarde mag niet leeg zijn']);
  });

  test('reports SPARQL results on a property, with the maturity label', async () => {
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          object('http://example.org/doc', [
            property({
              name: 'heeftVoorzitter',
              sparqlValidationResults: [
                {
                  resultMessage: 'Mandataris ontbreekt',
                  maturityLevel: 'Niveau 2',
                },
              ],
            }),
          ]),
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { errors } = await validateDocumentType([], 'Notulen');
    const sparqlError = errors.find(
      (e) => e.messages[0] === 'Mandataris ontbreekt',
    );
    expect(sparqlError).toBeDefined();
    expect(sparqlError?.path).toContain('(Maturiteit: Niveau 2)');
  });

  test('reports SPARQL results on the object itself', async () => {
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          {
            ...object('http://example.org/doc', []),
            sparqlValidationResults: [
              {
                resultMessage: 'Objectfout',
                resultPath: 'http://example.org/path',
              },
            ],
          },
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { errors } = await validateDocumentType([], 'Notulen');
    expect(errors).toContainEqual({
      url: '#validationBlock-1-1',
      path: 'Document 1 > path ',
      messages: ['Objectfout'],
      class: DOCUMENT,
    });
  });

  test('names the class and shape of the subject an error is about', async () => {
    const DOCUMENT_SHAPE =
      'https://data.vlaanderen.be/shacl/besluit-publicatie#DocumentShape';
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          object(
            'http://example.org/doc',
            [
              property({
                name: 'title',
                value: [''],
                actualCount: 0,
                valid: false,
              }),
            ],
            { usedShape: DOCUMENT_SHAPE },
          ),
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { errors } = await validateDocumentType([], 'Notulen');

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      path: 'Document 1 > title ',
      class: DOCUMENT,
      shape: DOCUMENT_SHAPE,
    });
  });

  test('leaves the shape out of a subject without one', async () => {
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          object('http://example.org/doc', [
            property({
              name: 'title',
              value: [''],
              actualCount: 0,
              valid: false,
            }),
          ]),
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { errors } = await validateDocumentType([], 'Notulen');

    expect(errors[0]).not.toHaveProperty('shape');
  });

  test('names the property shape of a property error', async () => {
    const DOCUMENT_SHAPE =
      'https://data.vlaanderen.be/shacl/besluit-publicatie#DocumentShape';
    const TITLE_PROPERTY_SHAPE =
      'https://data.vlaanderen.be/shacl/besluit-publicatie#DocumentShape-title';
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          object(
            'http://example.org/doc',
            [
              property({
                name: 'title',
                value: [''],
                actualCount: 0,
                valid: false,
                usedShape: TITLE_PROPERTY_SHAPE,
              }),
            ],
            { usedShape: DOCUMENT_SHAPE },
          ),
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { errors } = await validateDocumentType([], 'Notulen');

    // The property shape is more precise than the subject's node shape.
    expect(errors[0].shape).toBe(TITLE_PROPERTY_SHAPE);
  });

  test('names the node shape of an error on the subject itself', async () => {
    const DOCUMENT_SHAPE =
      'https://data.vlaanderen.be/shacl/besluit-publicatie#DocumentShape';
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          {
            ...object('http://example.org/doc', []),
            usedShape: DOCUMENT_SHAPE,
            sparqlValidationResults: [
              {
                resultMessage: 'Objectfout',
                resultPath: 'http://example.org/path',
              },
            ],
          },
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { errors } = await validateDocumentType([], 'Notulen');

    // There is no property to take a property shape from.
    expect(errors[0].shape).toBe(DOCUMENT_SHAPE);
  });

  test('falls back to the node shape for a property without one', async () => {
    const DOCUMENT_SHAPE =
      'https://data.vlaanderen.be/shacl/besluit-publicatie#DocumentShape';
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          object(
            'http://example.org/doc',
            [
              property({
                name: 'title',
                value: [''],
                actualCount: 0,
                valid: false,
                // No usedShape: a blank node property shape gets none.
              }),
            ],
            { usedShape: DOCUMENT_SHAPE },
          ),
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { errors } = await validateDocumentType([], 'Notulen');

    expect(errors[0].shape).toBe(DOCUMENT_SHAPE);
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

  test('skips a compliant document collection', async () => {
    validatePublication.mockResolvedValue({
      classes: [
        documentCollection([
          {
            ...object('http://example.org/doc', [property({ valid: true })]),
            validCount: 1,
          },
        ]),
      ],
      maturity: 'Niveau 0',
    });

    const { errors } = await validateDocumentType([], 'Agenda');
    expect(errors).toEqual([]);
  });

  test('reports maturity-level errors such as a missing class', async () => {
    validatePublication.mockResolvedValue({
      classes: [
        {
          classURI: 'http://example.org/Thing',
          className: 'Thing',
          count: 0,
          objects: [],
        },
      ],
      maturity: 'Niveau 0',
      maturityLevelReport: {
        maturityLevel1Report: {
          maturityLevel: 'Niveau 1',
          missingClasses: ['http://example.org/Thing'],
          missingOptionalProperties: [],
        },
        maturityLevel2Report: {
          maturityLevel: 'Niveau 2',
          missingClasses: [],
          missingOptionalProperties: [],
        },
        maturityLevel3Report: {
          maturityLevel: 'Niveau 3',
          missingClasses: [],
          missingOptionalProperties: [],
        },
      },
    });

    const { errors } = await validateDocumentType([], 'Notulen');
    expect(errors).toContainEqual({
      url: '#validationBlock-1',
      path: 'Thing (Maturiteit: Niveau 1)',
      messages: ['Klasse niet gevonden'],
      class: 'http://example.org/Thing',
    });
  });

  test('leaves the class and shape out of a mandataris error', async () => {
    validatePublication.mockResolvedValue({
      classes: [],
      maturity: 'Niveau 0',
      maturityLevelReport: {
        maturityLevel1Report: {
          maturityLevel: 'Niveau 1',
          missingClasses: [],
          missingOptionalProperties: [],
          mandatarissenThatAreNotDereferenced: ['http://example.org/bad'],
        },
      },
    });

    const { errors } = await validateDocumentType([], 'Notulen');

    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toHaveProperty('class');
    expect(errors[0]).not.toHaveProperty('shape');
  });

  test('returns both the raw res and the errors list', async () => {
    const res = { classes: [], maturity: 'Niveau 0' };
    validatePublication.mockResolvedValue(res);
    const report = await validateDocumentType([], 'Agenda', {
      includeExamples: true,
    });
    expect(report.res.classes).toBe(res.classes);
    expect(Array.isArray(report.errors)).toBe(true);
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
      { shape: `${SHAPES}behandelt`, url: '#validationBlock-1-1' },
      { shape: `${SHAPES}heeftAanwezigeBijStart`, url: '#validationBlock-1-2' },
      // The mandataris is only reachable as a value: its block is nested under
      // the property, at the value's position (the literal counts too).
      {
        shape: `${SHAPES}isBestuurlijkeAliasVan`,
        url: '#validationBlock-1-2-2-1',
      },
      // Agendapunten (class 2 holds two subjects): C-O-P.
      { shape: `${SHAPES}titel`, url: '#validationBlock-2-1-2' },
    ]);
  });

  test('lists every error occurrence at its own block', () => {
    const minimized = minimizeResult(zittingResult(), 'Notulen');

    expect(minimized.errors).toEqual([
      {
        message: 'Waarde mag niet leeg zijn',
        url: '#validationBlock-2-2-2',
        shape: `${SHAPES}titel`,
      },
    ]);
  });

  test('lists a top-level subject once, at its own block, even when nested elsewhere', () => {
    const minimized = minimizeResult(zittingResult(), 'Notulen');

    // agendapunt 2 is nested under the zitting and listed in its own class;
    // its titel error appears once, at the class block.
    const titelUrls = [...minimized.valid, ...minimized.errors]
      .filter((entry) => entry.shape === `${SHAPES}titel`)
      .map((entry) => entry.url);
    expect(titelUrls).toEqual([
      '#validationBlock-2-1-2',
      '#validationBlock-2-2-2',
    ]);
    // The mandataris appears twice as a value but is listed once.
    expect(
      minimized.valid.filter(
        (entry) => entry.shape === `${SHAPES}isBestuurlijkeAliasVan`,
      ),
    ).toHaveLength(1);
  });

  test('describes every shape once, including an optional one without a value', () => {
    const minimized = minimizeResult(zittingResult(), 'Notulen');

    expect(minimized.shapes[`${SHAPES}beschrijving`]).toEqual({
      class: AGENDAPUNT,
      className: 'Agendapunt',
      property: 'beschrijving',
      path: 'http://example.org/beschrijving',
      maturityLevel: 'Niveau 1',
    });
    // Valid without a value: neither a valid occurrence nor an error.
    const entries = [...minimized.valid, ...minimized.errors];
    expect(entries.some((e) => e.shape === `${SHAPES}beschrijving`)).toBe(
      false,
    );
    // No maturity level on the property: none on the shape either.
    expect(minimized.shapes[`${SHAPES}behandelt`]).not.toHaveProperty(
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
    expect(Object.keys(minimized.shapes)).toEqual([key]);
    expect(minimized.valid).toEqual([
      { shape: key, url: '#validationBlock-1-1' },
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
        shape: `${SHAPES}AgendapuntShape`,
        class: AGENDAPUNT,
      },
      {
        message: 'te kort',
        url: '#validationBlock-1-1',
        shape: `${SHAPES}titel`,
        maturityLevel: 'Niveau 2',
      },
      {
        message: 'geen hoofdletter',
        url: '#validationBlock-1-1',
        shape: `${SHAPES}titel`,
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

    expect(minimized.errors.slice(1)).toEqual([
      // No block for a class that is not in the result.
      {
        message: 'Klasse niet gevonden',
        class: `${BESLUIT}Stemming`,
        maturityLevel: 'Niveau 2',
      },
      // An unused optional property names the shape listed for it.
      {
        message: 'Optionele eigenschap werd nergens gebruikt.',
        url: '#validationBlock-2',
        shape: `${SHAPES}beschrijving`,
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

  test('names the invalid value of a property as text, a nested subject by its URI', () => {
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
      {
        message: 'Ongeldige waarde',
        value: 'http://example.org/doc',
        url: '#validationBlock-1-1',
        shape: `${SHAPES}inhoud`,
      },
      {
        message: 'Ongeldige waarde',
        value: 'not a date',
        url: '#validationBlock-1-1',
        shape: `${SHAPES}inhoud`,
      },
      // A count error keeps its fixed message and names no value.
      {
        message: 'Bevat te veel waardes.',
        url: '#validationBlock-1-2',
        shape: `${SHAPES}titel`,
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
          },
        },
      }),
      'Notulen',
    );

    expect(maturityLevelScores(minimized)).toEqual({
      // beschrijving now fails: the unused optional property names its shape.
      'Niveau 1': { rules: 3, passed: 1 },
      // isBestuurlijkeAliasVan passes; the missing class is one failed rule.
      'Niveau 2': { rules: 2, passed: 1 },
    });
  });
});
