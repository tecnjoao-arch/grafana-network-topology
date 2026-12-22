// utils/itemDePorta.ts — o nome de um item de interface do Zabbix, desmontado.
//
// Duas gramáticas, com ou sem o "HOST: " na frente:
//   "HOST: Interface 1:31(UPLK_FW): Bits sent"          → tráfego, status, erros
//   "HOST: Te0/0/7 [UPLK_FW] - Rx Power (dBm)"          → óptica
// A descrição (entre parênteses ou colchetes) é texto livre que alguém escreve
// no roteador e muda; host, porta e métrica é que dizem qual medida é.

export interface ItemDePorta {
  tipo: 'interface' | 'optica';
  host?: string;
  porta: string;
  /** undefined quando o nome não traz os parênteses; '.*' num texto que veio de regex */
  descricao?: string;
  metrica: string;
}

const INTERFACE = /^(?:(.+?): )?Interface ([^(]+?)\s*(?:\((.*)\))?: ([^:]+)$/i;
const OPTICA = /^(?:(.+?): )?(\S+) \[(.*)\] - (.+)$/;

/** Lê o nome de uma série ou o texto de um binding. O texto pode ser a regex
 *  simples que se usa para ignorar a descrição — "Interface X\(.*\): Speed" —;
 *  qualquer outra regex devolve null, porque não aponta uma porta só. */
export function lerItemDePorta(texto: string): ItemDePorta | null {
  const s = texto.trim().replace(/^\^/, '').replace(/\$$/, '').replace(/\\(.)/g, '$1');
  const i = INTERFACE.exec(s);
  const m = i ?? OPTICA.exec(s);
  if (!m) return null;
  const [, host, porta, descricao, metrica] = m;
  if (/[*+?|^${}\\]/.test(`${host ?? ''}${porta}${metrica}`)) return null;
  return { tipo: i ? 'interface' : 'optica', host: host?.trim(), porta: porta.trim(), descricao, metrica: metrica.trim() };
}
