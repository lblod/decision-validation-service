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

const { validateDocumentType } = await import('../lib/validation');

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
