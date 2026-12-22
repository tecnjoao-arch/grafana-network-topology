// utils/dataBinding.ts — Resolve um valor numérico a partir das séries do Grafana
// (DataFrame[]) usando um matcher de texto/regex + agregação.
// Genérico: funciona com Zabbix, Prometheus, Loki, etc.
//
// Performance: o painel re-renderiza a CADA tecla/arrasto no modo edição, e cada
// render resolve dezenas de bindings sobre o mesmo DataFrame[]. Por isso tudo é
// indexado uma única vez por chegada de dados (WeakMap na referência do array):
// strings de identificação pré-construídas, maior timestamp global e cache de
// resultado por binding. Sem isso, painéis com centenas de séries travavam o
// navegador durante a edição.

import { DataFrame, Field } from '@grafana/data';
import { ItemDePorta, lerItemDePorta } from './itemDePorta';

export type Aggregation = 'last' | 'first' | 'avg' | 'max' | 'min';

// Limite (ms) padrão de obsolescência, ajustável pelo painel via setStaleThresholdMs.
let defaultStaleMs = 180000;
/** Define o limite global de obsolescência (ms). 0 desativa a checagem de stale. */
export function setStaleThresholdMs(ms: number): void {
  defaultStaleMs = Math.max(0, ms || 0);
}

export interface MetricBinding {
  /** Filtra por refId da query (ex: "A"). Vazio = qualquer query */
  query?: string;
  /** Texto ou regex que casa com o nome da série / labels / campo */
  match: string;
  /** Como reduzir a série temporal a um número (padrão: last) */
  aggregation?: Aggregation;
}

/** Série temporal completa (tempo+valor) de um binding — para gráficos. */
export interface BindingSeries {
  times: number[];
  values: number[];
}

/** Separador entre as partes que formam o identificador de uma série. */
export const SEP = ' • ';

/** Partes genéricas do identificador: existem em qualquer série e não servem
 *  para distinguir uma da outra ('wide' é o nome que o frame ganha quando o
 *  datasource devolve no formato de tabela larga). */
const GENERIC_PART = /^(wide|long|value|values|time|series|metric|field|__\w+)$/i;

/** Reduz um identificador de série ao pedaço mais distintivo dele.
 *
 *  O MESMO item do Zabbix chega com identificadores diferentes conforme o
 *  formato que o datasource resolve usar:
 *    formato A:  "ROUTER-01: ICMP ping • Value"
 *    formato B:  "wide • ROUTER-01: ICMP ping • ROUTER-01: ICMP ping •
 *                 host=ROUTER-01 • ROUTER-01 • item=ICMP ping • ..."
 *  Gravar a string inteira amarra o binding a UM formato — quando o outro volta,
 *  nada casa e o mapa inteiro vira "série não encontrada". Como os dois contêm
 *  o segmento "ROUTER-01: ICMP ping", é ELE que deve ser guardado e casado.
 *
 *  Descarta partes genéricas e rótulos "chave=valor", e fica com o segmento
 *  mais longo — o mais específico. */
export function stableMatch(key: string): string {
  const parts = key.split(SEP).map((s) => s.trim()).filter(Boolean);
  const candidatos = parts.filter((p) => !GENERIC_PART.test(p) && !/^[\w.]+=/.test(p));
  if (candidatos.length === 0) return key.trim();
  return candidatos.reduce((a, b) => (b.length > a.length ? b : a));
}

/** Constrói uma string "pesquisável" que identifica uma série/campo. */
function haystack(frame: DataFrame, field: Field): string {
  const parts: string[] = [];
  if (frame.name) parts.push(frame.name);
  if (field.name) parts.push(field.name);
  const dn = (field.config as any)?.displayNameFromDS;
  if (dn) parts.push(dn);
  const labels = field.labels || (frame as any).labels;
  if (labels) {
    for (const k of Object.keys(labels)) parts.push(`${k}=${labels[k]}`, String(labels[k]));
  }
  return parts.join(SEP);
}

/** Converte um valor de campo em número SEM a armadilha do null.
 *
 *  Number(null) === 0 em JavaScript. O datasource Zabbix, ao fundir todas as
 *  séries num único frame "wide" (convertToWide em responseHandler.ts, disparado
 *  quando os primeiros timestamps coincidem — mais provável com alinhamento
 *  ativo), preenche as lacunas de cada coluna com NULL. Com Number() cru, cada
 *  null virava 0: tráfego "0 b/s", DOM "0.00 dBm" e ping 0 → equipamento DOWN,
 *  mapa inteiro vermelho sempre que o formato wide aparecia. NaN é filtrado
 *  por todos os consumidores; zero REAL (coletado) continua valendo. */
function toNum(x: unknown): number {
  return x === null || x === undefined || x === '' ? NaN : Number(x);
}

function reduce(values: number[], agg: Aggregation): number | undefined {
  const v = values.filter((n) => typeof n === 'number' && !isNaN(n));
  if (v.length === 0) return undefined;
  switch (agg) {
    case 'first': return v[0];
    case 'avg': return v.reduce((a, b) => a + b, 0) / v.length;
    case 'max': return Math.max(...v);
    case 'min': return Math.min(...v);
    case 'last':
    default: return v[v.length - 1];
  }
}

// ── Índice por referência do DataFrame[] ──────────────────────────────────────

interface IndexedField {
  hay: string;
  hayLower: string;
  /** Pedaços do hay separados por SEP, em minúsculas — usados no casamento
   *  por segmento exato, que sobrevive a mudança de formato do datasource. */
  segments: string[];
  refId: string;
  isNumber: boolean;
  field: Field;
  timeField?: Field;
  frameName: string;
}

interface SeriesIndex {
  fields: IndexedField[];
  maxTime: number;
  /** Porta + métrica → campos, montado só quando algum binding precisa (ver pelaPorta) */
  portas?: Map<string, Array<{ host?: string; f: IndexedField }>>;
  /** Cache de resultado por binding (chave inclui match/agg/query/staleMs) */
  results: Map<string, unknown>;
}

const indexCache = new WeakMap<DataFrame[], SeriesIndex>();

function getIndex(series: DataFrame[]): SeriesIndex {
  let idx = indexCache.get(series);
  if (idx) return idx;

  const fields: IndexedField[] = [];
  let maxTime = 0;
  for (const frame of series) {
    const timeField = frame.fields.find((f) => f.type === 'time');
    if (timeField) {
      const vals = timeField.values as unknown as any[];
      for (const val of vals) {
        const num = Number(val);
        if (!isNaN(num) && num > maxTime) maxTime = num;
      }
    }
    for (const field of frame.fields) {
      if (field.type !== 'number' && field.type !== 'string') continue;
      const hay = haystack(frame, field);
      fields.push({
        hay,
        hayLower: hay.toLowerCase(),
        segments: hay.split(SEP).map((s) => s.trim().toLowerCase()).filter(Boolean),
        refId: frame.refId ?? '',
        isNumber: field.type === 'number',
        field,
        timeField,
        frameName: frame.name ?? '',
      });
    }
  }
  idx = { fields, maxTime, results: new Map() };
  indexCache.set(series, idx);
  return idx;
}

/** Regex com quantificador aninhado — "(a+)+", "(\w+\s?)*", "(a|aa)+",
 *  "(.*x){9}" — faz o motor do navegador testar caminhos em quantidade
 *  exponencial: contra ~2000 séries, a cada atualização, trava a aba. E como o
 *  binding fica salvo no dashboard, trava para todo mundo que abrir.
 *  Heurística conservadora: grupo quantificado que tenha quantificador ou "|"
 *  dentro é arriscado. Os usos reais ("HOST.*bits received", "^HOST: ICMP
 *  ping$", "(Gi0/0/1|Te0/0/1)", "Rx Power (dBm)") passam. */
export function regexArriscada(padrao: string): boolean {
  // Um item por grupo aberto: o corpo dele já tem quantificador ou "|"?
  const grupos: boolean[] = [];
  const marca = () => {
    if (grupos.length) grupos[grupos.length - 1] = true;
  };
  // Fora da string vem undefined, e '...'.includes('') daria true
  const em = (c: string | undefined, conjunto: string) => c !== undefined && conjunto.includes(c);
  let classe = false; // dentro de [...], nada é quantificador
  for (let i = 0; i < padrao.length; i++) {
    const c = padrao[i];
    if (c === '\\') {
      i++; // o caractere escapado é literal
    } else if (classe) {
      classe = c !== ']';
    } else if (c === '[') {
      classe = true;
    } else if (c === '(') {
      grupos.push(false);
    } else if (c === ')') {
      const corpo = grupos.pop() ?? false;
      const quantificado = em(padrao[i + 1], '*+?{');
      if (corpo && quantificado) return true;
      if (corpo || quantificado) marca();
    } else if (em(c, '*+{|')) {
      marca();
    } else if (c === '?' && !em(padrao[i - 1], '(*+?}')) {
      marca(); // "a?" quantifica; "(?:", "(?=" e o lazy "*?" não
    }
  }
  return false;
}

/** A regex do binding — ou null quando o texto não é regex válida ou é
 *  arriscada; aí vale só o casamento por texto. */
export function regexDoBinding(match: string): RegExp | null {
  if (regexArriscada(match)) return null;
  try {
    return new RegExp(match, 'i');
  } catch {
    return null; // match inválido como regex → só substring
  }
}

/** Matcher: substring literal PRIMEIRO, regex como fallback. Nomes de itens do
 *  Zabbix costumam conter parênteses (ex: "Rx Power (dBm)"), que como regex
 *  viram grupos e nunca casam — colar o nome exato da série sempre funciona. */
function makeMatcher(match: string): (f: IndexedField) => boolean {
  const re = regexDoBinding(match);
  const lowerMatch = match.toLowerCase();
  const stable = stableMatch(match).toLowerCase();
  // Rede de segurança: quando o texto salvo é o identificador INTEIRO de um
  // formato e o datasource passa a devolver o outro, o casamento literal falha
  // em tudo de uma vez. Aí vale o segmento distintivo — comparado por igualdade
  // EXATA de segmento (não substring), pra "HOST: ICMP ping" nunca casar com
  // "HOST: ICMP ping loss".
  const usaSegmento = stable !== lowerMatch;
  return (f) =>
    f.hayLower.includes(lowerMatch)
    || (re ? re.test(f.hay) : false)
    || (usaSegmento && f.segments.includes(stable));
}

const chaveDaPorta = (p: ItemDePorta) => `${p.tipo}|${p.porta}|${p.metrica}`.toLowerCase();

/** Os campos da MESMA porta e métrica, seja qual for a descrição.
 *
 *  O Zabbix põe a descrição da interface no nome do item — "Interface
 *  Bundle-Ether1(LACP 20Gb): Bits sent" — e o binding guarda esse nome. Bastava
 *  alguém editar a descrição no roteador para o link inteiro sumir do mapa, com
 *  a porta no ar. O que identifica a medida é host + porta + métrica.
 *
 *  Só entra quando o nome salvo não casa com nada: enquanto casar, vale ele. Sem
 *  host no texto e com a porta em mais de um equipamento, não escolhe nenhum. */
function pelaPorta(idx: SeriesIndex, binding: MetricBinding, numeros: boolean): IndexedField[] {
  const alvo = lerItemDePorta(stableMatch(binding.match));
  if (!alvo) return [];
  if (!idx.portas) {
    idx.portas = new Map();
    for (const f of idx.fields) {
      const { host, item } = f.field.labels ?? {};
      const p = lerItemDePorta(item || stableMatch(f.hay));
      if (!p) continue;
      const k = chaveDaPorta(p);
      const lista = idx.portas.get(k);
      const entrada = { host: (host || p.host)?.toLowerCase(), f };
      if (lista) lista.push(entrada);
      else idx.portas.set(k, [entrada]);
    }
  }
  const host = alvo.host?.toLowerCase();
  const achados = (idx.portas.get(chaveDaPorta(alvo)) ?? []).filter(
    (x) => x.f.isNumber === numeros && (!binding.query || x.f.refId === binding.query) && (!host || x.host === host)
  );
  return new Set(achados.map((x) => x.host)).size > 1 ? [] : achados.map((x) => x.f);
}

interface Busca {
  achados: IndexedField[];
  /** Até onde idx.fields já foi olhado */
  pos: number;
  matches: (f: IndexedField) => boolean;
}

/** Os campos que o binding casa, na ordem em que chegaram: os numéricos ou os
 *  de texto. Todos os resolvedores passam por aqui.
 *
 *  Sob demanda: quase todos param no primeiro campo com valor, e varrer o resto
 *  das séries para cada binding dobrava o tempo de desenhar o mapa. A busca fica
 *  guardada no ponto em que parou, e o próximo resolvedor continua dali. */
function* camposDoBinding(idx: SeriesIndex, binding: MetricBinding, numeros: boolean): Generator<IndexedField> {
  const cacheKey = `c|${numeros ? 'n' : 't'}|${binding.query ?? ''}|${binding.match}`;
  let busca = idx.results.get(cacheKey) as Busca | undefined;
  if (!busca) {
    busca = { achados: [], pos: 0, matches: makeMatcher(binding.match) };
    idx.results.set(cacheKey, busca);
  }
  for (let i = 0; ; i++) {
    while (i >= busca.achados.length && busca.pos < idx.fields.length) {
      const f = idx.fields[busca.pos++];
      if (f.isNumber !== numeros || (binding.query && f.refId !== binding.query)) continue;
      if (busca.matches(f)) busca.achados.push(f);
    }
    if (i === 0 && busca.achados.length === 0) busca.achados = pelaPorta(idx, binding, numeros);
    if (i >= busca.achados.length) return;
    yield busca.achados[i];
  }
}

/** Lista identificadores legíveis de todas as séries (números e texto). */
export function listSeriesKeys(series: DataFrame[]): string[] {
  const keys = new Set<string>();
  for (const f of getIndex(series).fields) keys.add(f.hay);
  return Array.from(keys);
}

/** Opções de resolução. ignoreStale: não descarta valor antigo (capacidade,
 *  diagnóstico etc — métricas quase-estáticas, de coleta lenta no Zabbix). */
export interface ResolveOpts {
  ignoreStale?: boolean;
}

/** Por que um binding não entregou valor. A diferença importa para o NOC:
 *  'stale'   = a série existe mas parou de atualizar (item desabilitado no
 *              Zabbix, coletor parado) → queda real, manda técnico.
 *  'missing' = nenhuma série casou o matcher (item renomeado/removido, ou erro
 *              de digitação no binding) → provável problema de configuração.
 *  Sem essa distinção, um typo no binding fica visualmente idêntico a uma
 *  queda de verdade e vira fábrica de alarme falso. */
export type BindingState = 'ok' | 'stale' | 'missing';

export interface BindingResult {
  value?: number;
  state: BindingState;
  /** Idade da última amostra válida em ms (preenchido quando state='stale') */
  ageMs?: number;
}

const MISSING: BindingResult = Object.freeze({ state: 'missing' });

/** Resolve o valor numérico de um binding. undefined se nada casar.
 *  Atalho de `resolveBindingDetailed` para quem só quer o número. */
export function resolveBinding(series: DataFrame[], binding?: MetricBinding, opts?: ResolveOpts): number | undefined {
  return resolveBindingDetailed(series, binding, opts).value;
}

/** Resolve um binding devolvendo valor E o motivo da ausência (ver BindingState). */
export function resolveBindingDetailed(
  series: DataFrame[],
  binding?: MetricBinding,
  opts?: ResolveOpts
): BindingResult {
  if (!binding || !binding.match || series.length === 0) return MISSING;

  const idx = getIndex(series);
  const agg = binding.aggregation ?? 'last';
  const ignoreStale = !!opts?.ignoreStale;
  const cacheKey = `d|${binding.query ?? ''}|${agg}|${defaultStaleMs}|${ignoreStale ? 'S0' : 'S1'}|${binding.match}`;
  if (idx.results.has(cacheKey)) return idx.results.get(cacheKey) as BindingResult;

  let out: BindingResult = MISSING;

  for (const f of camposDoBinding(idx, binding, true)) {
    const vals = (f.field.values as unknown as any[]).map(toNum);

    // Checar se o dado está obsoleto (stale) comparando com o timestamp máximo global.
    // Só se aplica a 'last' (valor "agora"); agregações de janela (avg/max/min/first)
    // continuam válidas mesmo que o último ponto seja antigo. ignoreStale pula tudo.
    if (!ignoreStale && agg === 'last' && defaultStaleMs > 0 && f.timeField && idx.maxTime > 0) {
      const timeVals = f.timeField.values as unknown as any[];
      let lastIdx = -1;
      for (let i = vals.length - 1; i >= 0; i--) {
        if (typeof vals[i] === 'number' && !isNaN(vals[i])) {
          lastIdx = i;
          break;
        }
      }
      if (lastIdx !== -1) {
        const tVal = Number(timeVals[lastIdx]);
        // Tolerância respeita o intervalo REAL de coleta desta série: média dos
        // gaps entre as últimas amostras VÁLIDAS. Posições de array não servem —
        // o datasource preenche buracos com NaN, o que subestimava o intervalo
        // de itens lentos (ex: DOM a cada 5 min) e os matava como obsoletos.
        const sampleTimes: number[] = [];
        for (let i = lastIdx; i >= 0 && sampleTimes.length < 6; i--) {
          if (typeof vals[i] === 'number' && !isNaN(vals[i])) {
            const t = Number(timeVals[i]);
            if (!isNaN(t)) sampleTimes.push(t);
          }
        }
        const interval = sampleTimes.length >= 2
          ? (sampleTimes[0] - sampleTimes[sampleTimes.length - 1]) / (sampleTimes.length - 1)
          : 0;
        const tolerance = Math.max(defaultStaleMs, interval * 2.5);
        if (!isNaN(tVal) && (idx.maxTime - tVal > tolerance)) {
          // Obsoleto: não resolve valor (força queda no status)
          out = { state: 'stale', ageMs: idx.maxTime - tVal };
          break;
        }
      }
    }

    const reduced = reduce(vals, agg);
    if (reduced !== undefined) {
      out = { value: reduced, state: 'ok' };
      break;
    }
    // Série casou mas não tem nenhum ponto numérico utilizável: registra que
    // ela EXISTE (não é 'missing') e segue procurando um campo melhor.
    if (out.state === 'missing') out = { state: 'stale' };
  }

  idx.results.set(cacheKey, out);
  return out;
}

export function resolveBindingSeries(series: DataFrame[], binding?: MetricBinding): BindingSeries | undefined {
  if (!binding || !binding.match || series.length === 0) return undefined;

  const idx = getIndex(series);
  const cacheKey = `s|${binding.query ?? ''}|${binding.match}`;
  if (idx.results.has(cacheKey)) return idx.results.get(cacheKey) as BindingSeries | undefined;

  let out: BindingSeries | undefined = undefined;

  for (const f of camposDoBinding(idx, binding, true)) {
    if (!f.timeField) continue;
    const rawV = f.field.values as unknown as any[];
    const rawT = f.timeField.values as unknown as any[];
    const times: number[] = [];
    const values: number[] = [];
    for (let i = 0; i < rawV.length; i++) {
      const v = toNum(rawV[i]);
      const t = toNum(rawT[i]);
      if (!isNaN(v) && !isNaN(t)) {
        times.push(t);
        values.push(v);
      }
    }
    if (values.length) {
      out = { times, values };
      break;
    }
  }

  idx.results.set(cacheKey, out);
  return out;
}

/** A série que um binding casa, como o datasource a nomeou. */
export interface BindingIdentity {
  /** Nomes do item, na ordem de confiança ("HOST: Interface X(desc): Bits
   *  received"): o do campo e, quando difere, o do frame. */
  names: string[];
  /** Label host do campo — o backend do Zabbix põe em cada série. */
  host?: string;
  /** Query que trouxe a série. */
  refId: string;
}

/** Qual série o binding casa — não o valor, a identidade. O texto salvo no
 *  binding pode ser só um pedaço do nome (ou uma regex); quem precisa saber
 *  QUAL interface está sendo medida (o cartão do link) precisa do nome
 *  inteiro, com host. Mesmo critério de casamento do resolveBindingSeries. */
export function resolveBindingIdentity(series: DataFrame[], binding?: MetricBinding): BindingIdentity | undefined {
  if (!binding || !binding.match || series.length === 0) return undefined;

  const idx = getIndex(series);
  const cacheKey = `i|${binding.query ?? ''}|${binding.match}`;
  if (idx.results.has(cacheKey)) return idx.results.get(cacheKey) as BindingIdentity | undefined;

  let out: BindingIdentity | undefined = undefined;

  for (const f of camposDoBinding(idx, binding, true)) {
    // Mesma ordem do leitor do cartão (extrairLinks): o nome do campo e, se
    // ele não servir (em modo Text o campo se chama só "Value"), o do frame.
    const dn = (f.field.config as any)?.displayNameFromDS as string | undefined;
    const names = Array.from(new Set([dn || f.field.name || f.frameName, f.frameName].filter(Boolean)));
    out = { names, host: f.field.labels?.host, refId: f.refId };
    break;
  }

  idx.results.set(cacheKey, out);
  return out;
}

/** Resolve o valor textual de um binding (útil para extrair IPs ou status em texto). */
export function resolveTextBinding(series: DataFrame[], binding?: MetricBinding): string | undefined {
  if (!binding || !binding.match || series.length === 0) return undefined;

  const idx = getIndex(series);
  const cacheKey = `t|${binding.query ?? ''}|${binding.match}`;
  if (idx.results.has(cacheKey)) return idx.results.get(cacheKey) as string | undefined;

  let out: string | undefined = undefined;

  for (const f of camposDoBinding(idx, binding, false)) { // Apenas procura em campos de texto
    const vals = f.field.values as unknown as string[];
    // Pegar o último valor válido não vazio
    for (let i = vals.length - 1; i >= 0; i--) {
      if (vals[i] !== null && vals[i] !== undefined && vals[i] !== '') {
        out = String(vals[i]);
        break;
      }
    }
    if (out !== undefined) break;
  }

  idx.results.set(cacheKey, out);
  return out;
}

/** Uma série que um binding usa, com o host e o item como o Zabbix os rotula. */
export interface SerieUsada {
  /** Identificador único dentro dos dados (consulta + nome) */
  id: string;
  refId: string;
  host?: string;
  item?: string;
}

/** As séries de que um binding depende — para montar o filtro exato da
 *  consulta. Mesma ordem e mesmo casamento dos resolvedores: a primeira que
 *  casa E tem valor é a usada; as que casam antes dela sem valor nenhum
 *  entram também, porque o resolvedor passa por elas (e, tirá-las, mudaria
 *  qual série vem primeiro). Binding numérico olha os campos numéricos; só
 *  quando nenhum casa (IP, modelo do módulo) vale o campo de texto. */
export function seriesDoBinding(series: DataFrame[], binding?: MetricBinding): SerieUsada[] {
  if (!binding || !binding.match || series.length === 0) return [];
  const idx = getIndex(series);
  const cacheKey = `u|${binding.query ?? ''}|${binding.match}`;
  if (idx.results.has(cacheKey)) return idx.results.get(cacheKey) as SerieUsada[];

  const temValor = (f: IndexedField) => {
    const vals = f.field.values as unknown as any[];
    for (let i = vals.length - 1; i >= 0; i--) {
      if (f.isNumber ? !isNaN(toNum(vals[i])) : vals[i] !== null && vals[i] !== undefined && vals[i] !== '') return true;
    }
    return false;
  };
  const colhe = (numeros: boolean): SerieUsada[] => {
    const out: SerieUsada[] = [];
    for (const f of camposDoBinding(idx, binding, numeros)) {
      const labels = f.field.labels;
      out.push({ id: `${f.refId}|${f.hay}`, refId: f.refId, host: labels?.host, item: labels?.item });
      if (temValor(f)) break;
    }
    return out;
  };
  let out = colhe(true);
  if (out.length === 0) out = colhe(false);

  idx.results.set(cacheKey, out);
  return out;
}

/** Quantas medidas diferentes o texto do binding casa, quando nenhuma delas tem
 *  exatamente aquele nome — "ping" casa com o ping de todos os equipamentos, e o
 *  mapa mostra o primeiro que vier. 0 = o binding aponta para uma medida só. */
export function medidasAmbiguas(series: DataFrame[], binding: MetricBinding): number {
  if (!binding.match || series.length === 0) return 0;
  const campos = Array.from(camposDoBinding(getIndex(series), binding, true));
  const exato = stableMatch(binding.match).toLowerCase();
  if (campos.some((f) => f.segments.includes(exato))) return 0;
  const medidas = new Set(campos.map((f) => `${f.field.labels?.host}|${f.field.labels?.item ?? f.hay}`));
  return medidas.size > 1 ? medidas.size : 0;
}
