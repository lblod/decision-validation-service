import { describe, expect, test, vi } from 'vitest';

/*
 * validateDocumentType wraps the shape lookup + the library's validatePublication
 * and flattens the result into the frontend's `errors` list. These tests mock
 * the library so the error shaping is exercised in isolation, using realistic
 * ValidatedPublication fixtures.
 */
const validatePublication = vi.fn();

vi.mock('@lblod/lib-decision-validation', () => ({
  fetchDocument: vi.fn(),
  getBlueprintOfDocumentType: vi.fn(async () => []),
  getExampleOfDocumentType: vi.fn(() => []),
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

function object(uri: string, properties: unknown[]) {
  return {
    uri,
    class: DOCUMENT,
    className: 'Document',
    totalCount: properties.length,
    properties,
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
    });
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
    });
  });

  test('returns both the raw res and the errors list', async () => {
    const res = { classes: [], maturity: 'Niveau 0' };
    validatePublication.mockResolvedValue(res);
    const report = await validateDocumentType([], 'Agenda');
    expect(report.res).toBe(res);
    expect(Array.isArray(report.errors)).toBe(true);
  });
});
