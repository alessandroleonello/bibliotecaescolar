/**
 * Sincronização silenciosa dos dados que ficaram SÓ no navegador (localStorage)
 * para o Supabase.
 *
 * Contexto: antes, várias gravações eram recusadas pelo banco (RLS) sem erro
 * visível e o dado ficava apenas no localStorage do computador. Esta rotina
 * envia esses dados para o banco, sem interface e sem avisar o usuário.
 *
 * Regras de segurança:
 *  - Só INSERE o que ainda não existe no banco (por id, e por tombo/RA, que são
 *    únicos por escola). Nunca altera nem apaga registros existentes.
 *  - Roda uma única vez por escola em cada navegador, e só marca como concluída
 *    se não houve nenhuma falha (senão tenta de novo no próximo acesso).
 *  - Respeita as chaves estrangeiras: livros → exemplares → alunos → empréstimos
 *    → solicitações. O que depender de algo ausente é ignorado.
 *  - Funcionários não são sincronizados (exigem criar conta de login).
 */
import { supabase, isConfigured, fetchAllRows } from '../supabase.js';

const DONE_KEY = 'biblio_local_sync_done_v1_';
const CHUNK = 200;

let running = false;

function readLocal(key) {
  try {
    const raw = localStorage.getItem(key);
    const data = raw ? JSON.parse(raw) : [];
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function fetchIds(table, schoolId, columns) {
  return fetchAllRows((from, to) =>
    supabase.from(table).select(columns).eq('school_id', schoolId).order('id', { ascending: true }).range(from, to)
  );
}

async function insertChunks(table, rows) {
  let inserted = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const { error } = await supabase.from(table).upsert(chunk, { onConflict: 'id', ignoreDuplicates: true });
    if (error) throw new Error(`${table}: ${error.message}`);
    inserted += chunk.length;
  }
  return inserted;
}

export async function syncLocalDataToServer(schoolId) {
  if (!isConfigured || !supabase || !schoolId || running) return null;
  if (localStorage.getItem(DONE_KEY + schoolId)) return null;

  running = true;
  const summary = { books: 0, copies: 0, students: 0, loans: 0, requests: 0, skipped: 0 };

  try {
    const localBooks = readLocal('biblio_local_books_' + schoolId);
    const localCopies = readLocal('biblio_local_copies_' + schoolId);
    const localStudents = readLocal('biblio_local_students_' + schoolId);
    const localLoans = readLocal('biblio_local_loans_' + schoolId);
    const localRequests = readLocal('biblio_local_requests_' + schoolId);

    if (!localBooks.length && !localCopies.length && !localStudents.length &&
        !localLoans.length && !localRequests.length) {
      localStorage.setItem(DONE_KEY + schoolId, new Date().toISOString());
      return summary;
    }

    // ---------- Livros ----------
    const dbBookIds = new Set((await fetchIds('books', schoolId, 'id')).map(r => r.id));
    const newBooks = localBooks.filter(b => b && b.id && b.title && !dbBookIds.has(b.id));
    // total/disponíveis são recalculados pelo trigger ao inserir os exemplares
    await insertChunks('books', newBooks.map(b => ({
      id: b.id,
      school_id: schoolId,
      title: b.title,
      authors: Array.isArray(b.authors) ? b.authors : [b.authors || ''],
      publisher: b.publisher || '',
      isbn: b.isbn || '',
      category: b.category || 'Geral',
      year: b.year || null,
      edition: b.edition || '',
      synopsis: b.synopsis || '',
      cover_url: b.coverUrl || '',
      shelf_location: b.shelfLocation || '',
      total_copies: 0,
      available_copies: 0,
      active: b.active !== false
    })));
    summary.books = newBooks.length;
    newBooks.forEach(b => dbBookIds.add(b.id));

    // ---------- Exemplares ----------
    const dbCopies = await fetchIds('copies', schoolId, 'id,code');
    const dbCopyIds = new Set(dbCopies.map(r => r.id));
    const dbCopyCodes = new Set(dbCopies.map(r => String(r.code).toUpperCase()));
    const newCopies = [];
    for (const c of localCopies) {
      const code = String(c?.code || '').toUpperCase();
      if (!c?.id || !code || dbCopyIds.has(c.id) || dbCopyCodes.has(code) || !dbBookIds.has(c.bookId)) {
        if (c?.id && !dbCopyIds.has(c.id)) summary.skipped++;
        continue;
      }
      dbCopyCodes.add(code);
      newCopies.push({
        id: c.id,
        school_id: schoolId,
        book_id: c.bookId,
        code: c.code,
        status: c.status || 'available',
        condition: c.condition || 'Bom',
        notes: c.notes || ''
      });
    }
    await insertChunks('copies', newCopies);
    summary.copies = newCopies.length;
    newCopies.forEach(c => dbCopyIds.add(c.id));

    // ---------- Alunos ----------
    const dbStudents = await fetchIds('students', schoolId, 'id,ra');
    const dbStudentIds = new Set(dbStudents.map(r => r.id));
    const dbStudentRas = new Set(dbStudents.map(r => String(r.ra).trim()));
    const newStudents = [];
    for (const s of localStudents) {
      const ra = String(s?.ra || '').trim();
      if (!s?.id || !s.name || !ra || dbStudentIds.has(s.id) || dbStudentRas.has(ra)) {
        if (s?.id && !dbStudentIds.has(s.id)) summary.skipped++;
        continue;
      }
      dbStudentRas.add(ra);
      newStudents.push({
        id: s.id,
        school_id: schoolId,
        name: s.name,
        ra,
        ra_digit: s.raDigit || '',
        grade: s.grade || '',
        classroom: s.classroom || '',
        shift: s.shift || 'Manhã',
        active: s.active !== false,
        source: s.source === 'import' ? 'import' : 'manual',
        import_batch_id: s.importBatchId || null
      });
    }
    await insertChunks('students', newStudents);
    summary.students = newStudents.length;
    newStudents.forEach(s => dbStudentIds.add(s.id));

    // ---------- Empréstimos ----------
    const dbLoanIds = new Set((await fetchIds('loans', schoolId, 'id')).map(r => r.id));
    const newLoans = [];
    for (const l of localLoans) {
      if (!l?.id || dbLoanIds.has(l.id)) continue;
      if (!dbBookIds.has(l.bookId) || !dbCopyIds.has(l.copyId) || !dbStudentIds.has(l.studentId) ||
          !l.snapshot || !l.dueAt) {
        summary.skipped++;
        continue;
      }
      newLoans.push({
        id: l.id,
        school_id: schoolId,
        book_id: l.bookId,
        copy_id: l.copyId,
        student_id: l.studentId,
        snapshot: l.snapshot,
        loaned_at: l.loanedAt || new Date().toISOString(),
        due_at: l.dueAt,
        returned_at: l.returnedAt || null,
        renewals: l.renewals || 0,
        status: ['open', 'returned', 'lost'].includes(l.status) ? l.status : 'open',
        loaned_by: l.loanedBy || 'Bibliotecário',
        returned_by: l.returnedBy || null,
        request_id: l.requestId || null
      });
    }
    await insertChunks('loans', newLoans);
    summary.loans = newLoans.length;

    // ---------- Solicitações do catálogo ----------
    const dbRequestIds = new Set((await fetchIds('loan_requests', schoolId, 'id')).map(r => r.id));
    const newRequests = [];
    for (const r of localRequests) {
      if (!r?.id || dbRequestIds.has(r.id)) continue;
      if (!dbBookIds.has(r.bookId) || !r.studentName || !r.expiresAt) {
        summary.skipped++;
        continue;
      }
      newRequests.push({
        id: r.id,
        school_id: schoolId,
        book_id: r.bookId,
        book_title: r.bookTitle || '',
        student_name: r.studentName,
        grade: r.grade || '',
        student_ra: r.studentRa || '',
        status: ['pending', 'approved', 'rejected', 'expired'].includes(r.status) ? r.status : 'pending',
        created_at: r.createdAt || new Date().toISOString(),
        expires_at: r.expiresAt,
        handled_by: r.handledBy || null,
        handled_at: r.handledAt || null,
        rejection_reason: r.rejectionReason || null
      });
    }
    await insertChunks('loan_requests', newRequests);
    summary.requests = newRequests.length;

    localStorage.setItem(DONE_KEY + schoolId, new Date().toISOString());
    console.info('Sincronização local → servidor concluída:', summary);
    return summary;
  } catch (err) {
    // Silencioso para o usuário; tenta de novo no próximo acesso.
    console.warn('Sincronização local → servidor adiada:', err.message);
    return null;
  } finally {
    running = false;
  }
}
