// utils/errosInterface.ts — erros e descartes de UMA interface, para o quadro e a aba do modal do link.
//
// O cartão (src/cartao, cópia fiel) só guarda o ÚLTIMO valor destes quatro itens, e com 0 quando o item não veio:
// "não coletado" e "zero" ficavam iguais, e o quadro dizia "interface limpa" de uma interface descartando pacotes
// só porque a consulta do painel não pedia os descartes. Aqui a série é lida das consultas, e o que não veio
// fica de fora — quem mostra sabe a diferença.

import { DataFrame, Field, FieldType } from '@grafana/data';
import type { Amostras } from '../cartao/types';

export type ChaveErro = 'errosIn' | 'errosOut' | 'descartesIn' | 'descartesOut';
/** Só as chaves que a consulta devolveu. */
export type SeriesErros = Partial<Record<ChaveErro, Amostras>>;

export const ITENS_ERRO: Array<{ chave: ChaveErro; re: RegExp; rotulo: string }> = [
  { chave: 'errosIn', re: /^inbound packets with errors$/i, rotulo: 'erros de entrada' },
  { chave: 'errosOut', re: /^outbound packets with errors$/i, rotulo: 'erros de saída' },
  { chave: 'descartesIn', re: /^inbound packets discarded$/i, rotulo: 'descartes de entrada' },
  { chave: 'descartesOut', re: /^outbound packets discarded$/i, rotulo: 'descartes de saída' },
];
/** Os quatro itens, para o campo Item da consulta. */
export const FILTRO_ERROS = '(?:Inbound|Outbound) packets (?:with errors|discarded)';

/** "HOST: Interface Gi0/0/0/13(DESC): Inbound packets discarded" — o mesmo formato que o cartão lê. */
const NOME_RE = /^(?:([^:]+):\s+)?Interface\s+([^(]+)\((.*)\):\s+(.+)$/;

const valorEm = (f: Field, i: number): unknown =>
  typeof (f.values as any).get === 'function' ? (f.values as any).get(i) : (f.values as any)[i];

function amostras(tempo: Field, campo: Field): Amostras | undefined {
  const t: number[] = [], v: number[] = [];
  for (let i = 0; i < Math.min(tempo.values.length, campo.values.length); i++) {
    const ti = valorEm(tempo, i), vi = valorEm(campo, i);
    // Number(null) é 0: sem este corte a lacuna do quadro largo virava "zero erros".
    if (ti == null || vi == null || !Number.isFinite(Number(vi))) continue;
    t.push(Number(ti));
    v.push(Number(vi));
  }
  return t.length ? { t, v } : undefined;
}

/** As séries de erro e descarte de uma interface, dentro das respostas das consultas. */
export function extrairErros(frames: DataFrame[], host: string, iface: string): SeriesErros {
  const saida: SeriesErros = {};
  for (const frame of frames) {
    const tempo = frame.fields.find((f) => f.type === FieldType.time);
    if (!tempo) continue;
    for (const campo of frame.fields) {
      if (campo.type !== FieldType.number) continue;
      const m = NOME_RE.exec(campo.config?.displayNameFromDS || campo.name || '') ?? NOME_RE.exec(frame.name || '');
      if (!m || m[2].trim() !== iface) continue;
      const deQuem = (m[1] || campo.labels?.host || '').trim();
      if (deQuem && host && deQuem !== host) continue;
      const item = ITENS_ERRO.find((x) => x.re.test(m[4].trim()));
      if (!item || saida[item.chave]) continue;
      const a = amostras(tempo, campo);
      if (a) saida[item.chave] = a;
    }
  }
  return saida;
}

/** Os itens que a consulta não trouxe, por extenso. */
export const faltando = (s: SeriesErros): string[] => ITENS_ERRO.filter((x) => !s[x.chave]).map((x) => x.rotulo);

export const ultimoValor = (a?: Amostras): number | undefined => a?.v[a.v.length - 1];

/** A última amostra acima de zero (ms). */
export function ultimaOcorrencia(a?: Amostras): number | undefined {
  for (let i = (a?.v.length ?? 0) - 1; i >= 0; i--) if (a!.v[i] > 0) return a!.t[i];
  return undefined;
}

/** Pacotes por segundo: o Zabbix grava inteiro, mas o datasource interpola ao alinhar os horários (48,026…). */
export function fmtPacotes(v?: number): string {
  if (v === undefined) return '—';
  const n = v >= 10 ? Math.round(v) : Math.round(v * 10) / 10;
  return n === 0 && v > 0 ? '< 0,1' : n.toLocaleString('pt-BR');
}
