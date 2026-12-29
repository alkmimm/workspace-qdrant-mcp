import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { classifyQueryLanguage } from '../../src/utils/query-language.js';

describe('classifyQueryLanguage', () => {
  it('routes Portuguese questions through translation', () => {
    const verdict = classifyQueryLanguage(
      'Onde a fila aplica retry e backoff para itens que falharam?'
    );
    expect(verdict.isLikelyNonEnglish).toBe(true);
  });

  it('catches Portuguese carrying no diacritic at all', () => {
    // No accented character anywhere — the function-word floor has to carry it.
    const verdict = classifyQueryLanguage(
      'Onde a fila aplica retry e backoff para itens que falharam?'
    );
    expect(verdict.hasDiacritic).toBe(false);
    expect(verdict.romanceWords).toBeGreaterThanOrEqual(2);
    expect(verdict.isLikelyNonEnglish).toBe(true);
  });

  it('keeps English questions on the English path', () => {
    const verdict = classifyQueryLanguage(
      'Where does the queue apply retry and backoff for failed items?'
    );
    expect(verdict.isLikelyNonEnglish).toBe(false);
  });

  it('defaults identifier lookups to English rather than guessing', () => {
    // Neither language's function words appear; absence of English must never
    // by itself route a query into translation.
    for (const q of ['applyRRFFusion implementation', 'SPARSE_ONLY_WEIGHT sparse-only demotion']) {
      const verdict = classifyQueryLanguage(q);
      expect(verdict.isLikelyNonEnglish).toBe(false);
      expect(verdict.romanceWords).toBe(0);
    }
  });

  it('defaults keyword-shaped queries to English', () => {
    const verdict = classifyQueryLanguage('reciprocal rank fusion dense sparse');
    expect(verdict.isLikelyNonEnglish).toBe(false);
    expect(verdict.reason).toMatch(/defaulting to English/);
  });

  it('does not fire on an English query quoting one accented term', () => {
    // A lone diacritic must not outvote plain English — otherwise a query about
    // a café/naïve identifier would pay a pointless round-trip.
    const verdict = classifyQueryLanguage('Where is the café encoding handled in the parser?');
    expect(verdict.hasDiacritic).toBe(true);
    expect(verdict.isLikelyNonEnglish).toBe(false);
  });

  it('does not fire on an English query quoting one accented name', () => {
    // The name itself ends like a Portuguese word: one against one is a tie.
    expect(classifyQueryLanguage('commit by João').isLikelyNonEnglish).toBe(false);
    expect(classifyQueryLanguage('commit João').isLikelyNonEnglish).toBe(true);
  });

  it('uses Portuguese morphology when function words alone fall short', () => {
    // Only `onde` is a function word here; `usando` (-ando) has to carry it
    // past the floor. Caught by the dataset acceptance test below, not by any
    // hand-picked case.
    const verdict = classifyQueryLanguage(
      'Onde o daemon gera embeddings densos usando FastEmbed ONNX?'
    );
    expect(verdict.isLikelyNonEnglish).toBe(true);
    expect(verdict.romanceWords).toBeGreaterThanOrEqual(2);
  });

  it('does not let short English words trip a Romance suffix', () => {
    for (const q of ['undo the last write', 'append and end the batch']) {
      expect(classifyQueryLanguage(q).isLikelyNonEnglish).toBe(false);
    }
    // An ending needs two letters before it: "dao" and "vista" are not "-ao" and "-ista".
    expect(classifyQueryLanguage('dao vista').romanceWords).toBe(0);
  });

  it('catches Portuguese typed without accents and without question words', () => {
    // The shape of real queries that went out untranslated (2026-12-21).
    for (const q of [
      'validacao de pedido alerta regra',
      'tela de cadastro de livros do bibliotecario',
      'cadastro de tipo de pagamento entregador',
      'regras de desconto checkout backend',
    ]) {
      expect(classifyQueryLanguage(q).isLikelyNonEnglish, q).toBe(true);
    }
  });

  it('catches unaccented Portuguese that is mostly content words', () => {
    // No function word, or only `do`, which English claims too.
    for (const q of [
      'estoque minimo produto alerta reposicao',
      'historico precos fornecedor',
      'falha ao importar planilha',
      'horario do medico',
      'excluir endereco entrega',
    ]) {
      expect(classifyQueryLanguage(q).isLikelyNonEnglish, q).toBe(true);
    }
  });

  it('catches Portuguese grammar around English jargon', () => {
    // Nothing but short prepositions gives these away.
    for (const q of [
      'upload com timeout na api',
      'commit com rebase no branch',
      'merge sem conflict na release',
      'token por header ou cookie',
      'cache dos tokens nas sessions',
      'backup das tables no bucket',
      'erro no login',
      'os endpoints de login',
      'layout do card no dashboard',
      'warning no build do worker',
    ]) {
      expect(classifyQueryLanguage(q).isLikelyNonEnglish, q).toBe(true);
    }
  });

  it('catches Portuguese around an English noun of the code', () => {
    for (const q of [
      'paginação no search',
      'validação de query',
      'ordenacao no search',
      'permissao de files',
    ]) {
      expect(classifyQueryLanguage(q), q).toMatchObject({
        isLikelyNonEnglish: true,
        englishWords: 1,
      });
    }
    // The noun still counts against a single Portuguese word.
    expect(classifyQueryLanguage('servidor query').isLikelyNonEnglish).toBe(false);
  });

  it('reads a word the same with, without and with decomposed accents', () => {
    const accented = 'histórico de preços do próximo mês';
    for (const q of [accented, 'historico de precos do proximo mes', accented.normalize('NFD')]) {
      expect(classifyQueryLanguage(q), q).toMatchObject({
        isLikelyNonEnglish: true,
        romanceWords: 4,
      });
    }
    expect(classifyQueryLanguage('configuração'.normalize('NFD')).hasDiacritic).toBe(true);
  });

  it('needs more than words English shares with Portuguese', () => {
    for (const q of [
      'no retry as fallback for os signals',
      'TODO comments with no owner',
      'intro outro animation no delay',
      'de novo genome assembly',
      'persist todos as json',
      'mark todo as done',
      'do once no retry',
      'tests do no cleanup',
      'if no query do full scan',
    ]) {
      expect(classifyQueryLanguage(q).isLikelyNonEnglish, q).toBe(false);
    }
  });

  it('does not count a shared word once the query has an English function word', () => {
    // no + as + os would outvote `for` with the help of a single `dos`.
    const query = 'no dos prompt as fallback for os images';
    expect(classifyQueryLanguage(query)).toMatchObject({
      isLikelyNonEnglish: false,
      romanceWords: 1,
      englishWords: 1,
    });
    expect(classifyQueryLanguage('backup dos dados no servidor').romanceWords).toBe(4);
  });

  it('leaves a long English keyword list alone when it quotes two Portuguese labels', () => {
    const labels = 'Salvar Cancelar';
    expect(classifyQueryLanguage(labels).isLikelyNonEnglish).toBe(true);
    expect(
      classifyQueryLanguage(`dialog footer button row spacing dropdown menu ${labels}`)
        .isLikelyNonEnglish
    ).toBe(false);
  });

  it('does not read function words out of code-shaped tokens', () => {
    // da+de from a commit hash, `com` from domains, `in` from an identifier.
    for (const q of [
      'QA da417de9bb02 test fixture recovery',
      'c01.clientes.example.com.br per domain branding',
      'demo onboarding seed vendas@example.com admin@example.com',
      'cadastroFornecedora txtNomeFornecedora success alert',
    ]) {
      expect(classifyQueryLanguage(q).romanceWords, q).toBe(0);
    }
    const mixed = classifyQueryLanguage('carrega pedido pelo codigo do entregador in_03_rules');
    expect(mixed.englishWords).toBe(0); // not the `in` of the identifier
  });

  it('leaves English alone where it brushes the new words and endings', () => {
    for (const q of [
      'scenario runner for the payment vendor',
      'corridor detection de facto standard',
      'client registration form validation',
      'travel booking scenario canada nevada',
      'laravel tornado memento commando',
      'calico no route to pod',
      'factorio mod as zip',
      'avocados and tornados no stock',
    ]) {
      expect(classifyQueryLanguage(q).isLikelyNonEnglish, q).toBe(false);
    }
  });

  it('handles empty and punctuation-only input without firing', () => {
    for (const q of ['', '   ', '???', '---']) {
      expect(classifyQueryLanguage(q).isLikelyNonEnglish).toBe(false);
    }
  });

  it('reports a reason on every verdict', () => {
    for (const q of ['Onde está o chunker?', 'Where is the chunker?', 'chunker']) {
      expect(classifyQueryLanguage(q).reason.length).toBeGreaterThan(0);
    }
  });
});

/**
 * Acceptance gate for the language gate (plan phase 1): it must classify the
 * bundled benchmark exactly — every `pt-` query routed to translation, every
 * other query left on the English path. Reading the real dataset rather than a
 * fixture is deliberate: when the bucket grows, this test is what proves the
 * gate still covers it.
 */
describe('classifyQueryLanguage over the bundled benchmark dataset', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const datasetPath = join(here, '../../scripts/benchmark-data/semantic-search-quality.yaml');
  const dataset = parseYaml(readFileSync(datasetPath, 'utf8')) as {
    queries: Array<{ id: string; query: string }>;
  };

  it('routes every pt- query through translation', () => {
    const ptQueries = dataset.queries.filter((q) => q.id.startsWith('pt-'));
    expect(ptQueries.length).toBeGreaterThanOrEqual(33);

    const escaped = ptQueries.filter((q) => !classifyQueryLanguage(q.query).isLikelyNonEnglish);
    expect(escaped.map((q) => q.id)).toEqual([]);
  });

  it('leaves every non-pt query on the English path', () => {
    const others = dataset.queries.filter((q) => !q.id.startsWith('pt-'));
    expect(others.length).toBeGreaterThanOrEqual(38);

    const misrouted = others.filter((q) => classifyQueryLanguage(q.query).isLikelyNonEnglish);
    expect(misrouted.map((q) => q.id)).toEqual([]);
  });
});
