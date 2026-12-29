// Antes de qualquer trecho de código sair para a API, tiramos o que parece
// segredo ou dado pessoal. É uma rede de segurança, não substitui as exclusões.

const RULES = [
  // chaves e tokens comuns
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '<SEGREDO>'],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, '<SEGREDO>'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '<SEGREDO>'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, '<SEGREDO>'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, '<SEGREDO>'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '<SEGREDO>'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<CHAVE_PRIVADA>'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '<JWT>'],
  // atribuições do tipo password = "...", apiKey: '...'
  [/((?:pass(?:word)?|senha|secret|token|api[_-]?key|private[_-]?key)\s*[:=]\s*)(['"`])[^'"`\n]{4,}\2/gi, '$1$2<SEGREDO>$2'],
  // dados pessoais (Brasil)
  [/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '<CPF>'],
  [/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, '<CNPJ>'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<EMAIL>'],
  // só telefone escrito como telefone: (11) 91234-5678 ou +55 11 91234-5678
  [/(?:\+55\s?)?\(\d{2}\)\s?9?\d{4}-?\d{4}\b/g, '<TELEFONE>'],
  [/\+55\s?\d{2}\s?9?\d{4}-?\d{4}\b/g, '<TELEFONE>'],
];

export function redact(text) {
  let out = text;
  let hits = 0;
  for (const [rx, rep] of RULES) {
    out = out.replace(rx, (...m) => { hits++; return typeof rep === 'string' ? rep.replace(/\$(\d)/g, (_, n) => m[Number(n)] ?? '') : rep; });
  }
  return { text: out, hits };
}
