/**
 * Supabase Modular Client Initialization (ES Modules via CDN)
 * Zero build tools required.
 */
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { getActiveSupabaseConfig } from './supabase-config.js';

const config = getActiveSupabaseConfig();

let supabase = null;
let isConfigured = false;

try {
  isConfigured = !config.anonKey.includes('DEMO-KEY') && config.url.startsWith('https://');
  if (isConfigured) {
    supabase = createClient(config.url, config.anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true
      }
    });
  }
} catch (err) {
  console.warn('Supabase initialization fallback:', err);
}

/**
 * Creates a secondary Supabase client (without session persistence)
 * Used by superadmin / school_admin to provision new accounts without losing their active login.
 */
export function getSecondarySupabase() {
  const cfg = getActiveSupabaseConfig();
  return createClient(cfg.url, cfg.anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  });
}

/**
 * Keep-Alive Heartbeat:
 * Executado ao carregar para registrar atividade no banco de dados
 * e prevenir a pausa automática de 7 dias do plano gratuito do Supabase.
 */
export async function pingHeartbeat() {
  if (!isConfigured || !supabase) return;
  try {
    const { error } = await supabase
      .from('heartbeat')
      .update({ last_ping: new Date().toISOString() })
      .eq('id', 1);

    if (error) {
      // Se não existir linha id=1, tenta inserir
      await supabase.from('heartbeat').upsert({ id: 1, last_ping: new Date().toISOString() });
    }
    console.log('💓 Supabase Heartbeat: Ping de atividade registrado com sucesso.');
  } catch (e) {
    console.warn('Aviso de Heartbeat Supabase:', e.message);
  }
}

export const isSupabaseConfigured = () => isConfigured;

/**
 * O supabase-js NÃO lança exceção quando o banco recusa uma gravação (RLS,
 * chave duplicada etc.): ele devolve { error }. Esta função transforma esse
 * retorno em uma exceção, para a tela mostrar o problema em vez de fingir
 * que salvou.
 * Uso: assertOk(await supabase.from('x').insert(...), 'salvar x');
 */
export function assertOk(result, action = 'salvar os dados') {
  const error = result && result.error;
  if (error) {
    console.error(`Erro ao ${action}:`, error);
    throw new Error(`Não foi possível ${action}: ${error.message || 'erro no servidor.'}`);
  }
  return result;
}

/**
 * Busca todos os registros de uma consulta paginada no Supabase,
 * contornando o limite padrão de 1000 linhas por requisição do PostgREST.
 * @param {(from: number, to: number) => Promise<{data: any[], error: any}>} buildQuery
 * @param {number} pageSize
 */
export async function fetchAllRows(buildQuery, pageSize = 1000) {
  const allRows = [];
  let from = 0;

  while (true) {
    const to = from + pageSize - 1;
    const { data, error } = await buildQuery(from, to);
    if (error) throw error;
    if (!data || data.length === 0) break;

    allRows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }

  return allRows;
}

export { supabase, isConfigured };
