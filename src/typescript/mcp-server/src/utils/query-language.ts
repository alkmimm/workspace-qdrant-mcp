/**
 * Cheap, local language gate for search queries.
 *
 * WHY — see docs/plans/2026-08-11-query-translation-plan.md. A Portuguese query
 * against this English code corpus loses to LANGUAGE HOMOPHILY: the 8
 * predominantly-Portuguese docs in the repo take 16.3% of top-10 slots on `pt-`
 * benchmark queries against 1.1% on English ones (14.5x over-represented, from
 * 0.4% of indexed files), and in 5 of 10 failures one sits in the top 3,
 * displacing the correct code. The embedder retrieves Portuguese text BECAUSE
 * it is Portuguese.
 *
 * The fix is to also search a translated copy of the query. Translation costs an
 * SLM round-trip, so this gate decides — with no network and no model — whether
 * that cost is worth paying. English queries, the common path, must not pay it.
 *
 * DESIGN: biased toward answering ENGLISH when unsure.
 *   - a false "non-English" wastes a round-trip and translates already-English
 *     text;
 *   - a false "English" merely preserves today's behaviour.
 * Neither is catastrophic, but the first is a regression in the common path, so
 * evidence is required to leave it: a query must show a positive Romance signal,
 * never merely an absence of English. That is what keeps identifier queries
 * ("applyRRFFusion implementation") and keyword-shaped ones ("reciprocal rank
 * fusion dense sparse") — which carry no signal at all — on the English path by
 * default.
 *
 * Scope is deliberately Portuguese/Spanish, the languages this deployment
 * actually sees. It is a routing heuristic, not language identification.
 *
 * Accents are removed from the query before any word is compared, so every word
 * and ending below is spelled without them: Portuguese is often typed that way.
 */

/**
 * Letters that essentially do not occur in English prose but are common in
 * Portuguese and Spanish. A single one is strong evidence on its own.
 */
const ROMANCE_DIACRITICS = /[áàâãéêíóôõúüçñ]/i;

const words = (list: string): string[] => list.trim().split(/\s+/);

/**
 * Portuguese/Spanish function words. "a", "e" and "o" are left out: single
 * letters say nothing.
 */
const ROMANCE_WORDS: ReadonlySet<string> = new Set(
  words(`
    onde como qual quais quando porque por quem que quanto quantos nao sao esta estao este essa esse
    isso de da dos das na nos nas ao aos em ou pelo pela pelos pelas para com sem sobre entre um uma
    uns umas ser foi tem faz deve pode usa usar mais menos muito cada toda todas deste desta desse
    dessa neste nesta nesse nessa ele ela seu sua seus suas estar dois duas tres ainda antes depois
    dentro fora hoje ontem sempre nunca tambem apenas mesmo mesma outra nenhum nenhuma qualquer
    enquanto durante desde existe precisa
  `)
);

/**
 * Everyday Portuguese words of software queries, singular (a plural "s" is
 * accepted). General vocabulary that English queries do not use. Most words are
 * recognised by {@link ROMANCE_ENDING}; one belongs here only when its ending
 * says nothing.
 */
const ROMANCE_CONTENT_WORDS: ReadonlySet<string> = new Set(
  words(`
    acesso alerta ambiente aviso banco busca cadastro campo chave cliente codigo coluna conta consulta
    contato conteudo contrato dado empresa endereco erro estoque etapa evento exemplo ferramenta
    fila filtro fluxo fonte grupo janela limite lista mapa maquina membro modelo mudanca nome numero
    objeto pacote pagina painel perfil pergunta pessoa plataforma preco processo produto projeto registro
    regra resposta resumo seguranca semana servidor sistema tabela tarefa tela teste texto tipo
    titulo valor valore venda
    abrir adicionar alterar apagar baixar buscar calcular cancelar carregar configurar confirmar
    consultar copiar corrigir criar editar enviar executar exibir exportar fazer fechar filtrar gerar
    importar limpar listar manter mostrar mudar permitir receber rodar salvar testar trocar
    validar voltar
    abre aparece chama envia fecha funciona gera mostra muda recebe retorna roda salva
  `)
);

/**
 * Words of both languages: "no", "as", "do", a `TODO`, an "outro". They count as
 * Romance only while the query has no English function word ("no retry as fallback
 * for os signals"), and never on their own ("mark todo as done") except as in
 * {@link stringsJargon}. "novo" is in no list because of "de novo".
 */
const SHARED_WORDS: ReadonlySet<string> = new Set(words('do no as os todo todos outro'));

/** English function words. Presence pushes back toward the English path. */
const ENGLISH_WORDS: ReadonlySet<string> = new Set(
  words(`
    where how what which when who why whose the is are was were does did can should would
    in on for with that this these those from into and or not of to at by be been if
  `)
);

/**
 * English nouns that Portuguese queries borrow ("paginação no search"). They push
 * back too, but do not make the shared words around them English.
 */
const ENGLISH_NOUNS: ReadonlySet<string> = new Set(
  words('implementation search file files query code')
);

/**
 * Endings with essentially no English counterpart.
 *
 * Enumerating words alone left real Portuguese queries below the floor: most of
 * them are content words. Morphology generalizes where a word list cannot, and
 * it is what keeps the floor at 2 instead of dropping it to 1 (which would fire
 * on English queries like "de novo assembly", where `de` collides with the
 * Portuguese preposition). Endings English shares are left out: `-ar`/`-er`
 * ("calendar"), `-ica` ("replica"), `-oes` ("echoes"), the bare `-idor`
 * ("corridor").
 *
 * Requires 2+ leading characters so a short word cannot BE a suffix ("dao",
 * "vista").
 */
const ROMANCE_ENDING = new RegExp(
  `^.{2,}(?:${[
    'ao|[csx]oes', // versao, versoes
    '[aei]ndo|[ai]d[oa]s?', // usando, criado, vencida
    'mentos?|mente|dades?|age(?:m|ns)|ncias?', // pagamento, somente, unidade, mensagem, frequencia
    '[ae]dor|[aei]dor(?:es|as?)|istas?', // contador, servidores, analista
    'eir[oa]s?|[ao]ri[oa]s?', // primeiro, horario, memoria
    'icos?|icios?|ivos?|culos?|metros?', // historico, inicio, arquivo, calculo, parametro
    '[ai]vel|[aeiou]veis|ais|[td]uras?', // possivel, variaveis, locais, leitura
    '[ln]h[aeo]s?', // falha, linha
    'i[zc]ar|uir', // atualizar, publicar, excluir
  ].join('|')})$`,
  'u'
);

/**
 * English words and names that end like Portuguese words, singular (a plural "s"
 * is accepted).
 */
const ENGLISH_LOOKALIKES: ReadonlySet<string> = new Set(
  words(`
    aikido ambassador arista armada avocado ballista barbados barista bavaria bravado bulgaria cacao
    calico canada cicada collada colorado commando crescendo curacao diminuendo ecuador emporia euphoria
    factorio fernando florida futura granada gravel grenada guido honduras innuendo kannada labrador
    laravel lucida macao malaria memento mexico mikado monado nevada nintendo ontario orlando piranha
    sacramento salvador scenario stratagem swivel tornado travel unravel valencia victoria xiao yubico
  `)
);

/** Minimum distinct Romance signals required when no diacritic is present. */
const ROMANCE_WORD_FLOOR = 2;

/**
 * Minimum share of the distinct words they must make up. A long English keyword
 * list that quotes two Portuguese names is an English query.
 */
const ROMANCE_MIN_SHARE = 0.25;

export interface QueryLanguageVerdict {
  /** True when the query should be routed through translation. */
  isLikelyNonEnglish: boolean;
  /** Distinct Romance words matched, by list or by ending. */
  romanceWords: number;
  /** Distinct English words matched. */
  englishWords: number;
  /** Whether a Romance diacritic was present. */
  hasDiacritic: boolean;
  /** Short, human-readable justification — surfaced in logs/telemetry. */
  reason: string;
}

/**
 * A code-shaped run: it holds a digit, `_` or `@`, joins letters with a dot, or
 * is camelCase. Split into letters, its pieces fake function words — the commit
 * `da417de9bb02` reads as `da` + `de`, `vendas@example.com` as `com`, `in_03_rules`
 * as `in` — so it is dropped whole: evidence of neither language.
 */
const CODE_SHAPED = /[\p{N}_@]|\p{L}\.\p{L}|\p{Ll}\p{Lu}/u;

/**
 * Tokenize for word matching: remove accents, drop code-shaped runs, lowercase,
 * split on anything that is not a letter.
 */
function wordTokens(query: string): string[] {
  return query
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .split(/\s+/)
    .filter((run) => !CODE_SHAPED.test(run))
    .flatMap((run) => run.toLowerCase().split(/[^\p{L}]+/u))
    .filter((token) => token.length > 0);
}

/** Whether a token is a Romance word that English does not have, by list or by ending. */
function isRomance(token: string): boolean {
  const either = (list: ReadonlySet<string>): boolean =>
    list.has(token) || list.has(token.replace(/s$/, ''));
  return (
    ROMANCE_WORDS.has(token) ||
    either(ROMANCE_CONTENT_WORDS) ||
    (ROMANCE_ENDING.test(token) && !either(ENGLISH_LOOKALIKES))
  );
}

/**
 * Whether "do" and "no" string English jargon together in Portuguese: "layout do card
 * no dashboard". English starts with one of them or puts them side by side ("do once
 * no retry", "tests do no cleanup").
 */
function stringsJargon(tokens: readonly string[]): boolean {
  const doAt = tokens.indexOf('do');
  const noAt = tokens.indexOf('no');
  return Math.min(doAt, noAt) > 0 && Math.abs(doAt - noAt) > 1;
}

/**
 * Decide whether `query` should be routed through translation.
 *
 * Pure and allocation-light — safe to call on every search.
 */
export function classifyQueryLanguage(query: string): QueryLanguageVerdict {
  const tokens = wordTokens(query);
  const distinct = new Set(tokens);

  let shared = 0;
  let englishFunctionWords = 0;
  let englishNouns = 0;
  let onlyRomance = 0;
  for (const token of distinct) {
    if (SHARED_WORDS.has(token)) shared += 1;
    else if (ENGLISH_WORDS.has(token)) englishFunctionWords += 1;
    else if (ENGLISH_NOUNS.has(token)) englishNouns += 1;
    else if (isRomance(token)) onlyRomance += 1;
  }
  const englishWords = englishFunctionWords + englishNouns;
  const romanceWords = onlyRomance + (englishFunctionWords === 0 ? shared : 0);

  const hasDiacritic = ROMANCE_DIACRITICS.test(query.normalize('NFC'));

  // A diacritic is strong evidence, but not licence to ignore a query that is
  // otherwise plainly English (an English sentence quoting one accented term).
  if (hasDiacritic && (englishWords === 0 || romanceWords > englishWords)) {
    return {
      isLikelyNonEnglish: true,
      romanceWords,
      englishWords,
      hasDiacritic,
      reason: `Romance diacritic with ${romanceWords} Romance vs ${englishWords} English words`,
    };
  }

  // No diacritic: require a real Romance signal that also beats the English one.
  if (
    (onlyRomance > 0 || stringsJargon(tokens)) &&
    romanceWords >= ROMANCE_WORD_FLOOR &&
    romanceWords > englishWords &&
    romanceWords >= distinct.size * ROMANCE_MIN_SHARE
  ) {
    return {
      isLikelyNonEnglish: true,
      romanceWords,
      englishWords,
      hasDiacritic,
      reason: `${romanceWords} Romance words vs ${englishWords} English`,
    };
  }

  return {
    isLikelyNonEnglish: false,
    romanceWords,
    englishWords,
    hasDiacritic,
    reason:
      romanceWords === 0 && englishWords === 0
        ? 'no function words in either language — defaulting to English'
        : `English path (${englishWords} English vs ${romanceWords} Romance words)`,
  };
}

/**
 * Whether a model asked to translate `query` handed back Portuguese.
 *
 * Looking non-English is not enough: a good translation may keep the names it was
 * asked about ("Relatório de Vendas error screen"). What tells them apart is what the
 * reply adds to the query: a translation adds English, a rewording adds Portuguese
 * for at least half ("A query é montada no construtor") and an echo adds nothing.
 */
export function isUntranslated(reply: string, query: string): boolean {
  if (!classifyQueryLanguage(reply).isLikelyNonEnglish) return false;
  const asked = new Set(wordTokens(query));
  // "a" is an article in both languages.
  const added = [...new Set(wordTokens(reply))].filter((word) => word !== 'a' && !asked.has(word));
  const portuguese = added.filter(
    (word) => word.length === 1 || SHARED_WORDS.has(word) || isRomance(word)
  );
  return portuguese.length * 2 >= added.length;
}
