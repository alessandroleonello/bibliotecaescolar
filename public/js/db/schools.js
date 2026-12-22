/**
 * Supabase Service: Schools, School Admins, Categories & Staff Management
 */
import { supabase, isConfigured, getSecondarySupabase, pingHeartbeat, assertOk } from '../supabase.js';

const STORAGE_KEY = 'biblio_local_schools';
const STAFF_KEY = 'biblio_local_staff_';

export const DEFAULT_CATEGORIES = [
  'Literatura Brasileira',
  'Literatura Estrangeira',
  'Infantojuvenil',
  'Ficção Científica',
  'História & Geografia',
  'Ciências',
  'Poesia',
  'Didático',
  'Quadrinhos / HQ',
  'Outros'
];

function getLocalSchools() {
  const data = localStorage.getItem(STORAGE_KEY);
  return data ? JSON.parse(data) : [];
}

function saveLocalSchools(schools) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(schools));
}

/**
 * Lista todas as escolas
 */
export async function listSchools() {
  if (isConfigured && supabase) {
    try {
      const { data, error } = await supabase.from('schools').select('*').order('name');
      if (data && !error && data.length > 0) return data;
    } catch (e) {
      console.warn('Fallback local schools:', e);
    }
  }
  return getLocalSchools();
}

/**
 * Busca escola por ID
 */
export async function getSchool(schoolId) {
  if (isConfigured && supabase) {
    try {
      const { data, error } = await supabase.from('schools').select('*').eq('id', schoolId).single();
      if (data && !error) return data;
    } catch (e) {
      console.warn(e);
    }
  }
  return getLocalSchools().find(s => s.id === schoolId) || null;
}

/**
 * Busca escola por slug (para o catálogo público)
 */
export async function getSchoolBySlug(slug) {
  if (!slug) return null;
  const cleanSlug = slug.trim().toLowerCase();
  if (isConfigured && supabase) {
    try {
      const { data, error } = await supabase
        .from('schools')
        .select('*')
        .eq('slug', cleanSlug)
        .maybeSingle();
      if (data && !error) return data;
    } catch (e) {
      console.warn(e);
    }
  }
  return getLocalSchools().find(s => (s.slug || '').toLowerCase() === cleanSlug) || null;
}

/**
 * Cadastra uma nova escola e cria a conta do gestor escolar no Supabase Auth
 */
export async function createSchool({ name, email, slug, phone = '', password = '' }) {
  const cleanSlug = (slug || name)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');

  const schoolId = 'esc-' + Date.now();
  const cleanEmail = email.trim().toLowerCase();
  const userPassword = password ? password.trim() : ('Escola@' + Math.floor(1000 + Math.random() * 9000));

  const schoolData = {
    id: schoolId,
    name,
    email: cleanEmail,
    slug: cleanSlug,
    phone,
    status: 'active',
    settings: {
      loanDays: 14,
      maxLoansPerStudent: 2,
      renewalsAllowed: 1,
      blockIfOverdue: true,
      publicCatalogEnabled: true,
      grades: ['6º ano', '7º ano', '8º ano', '9º ano', '1º EM', '2º EM', '3º EM'],
      requestHoldHours: 48,
      categories: [...DEFAULT_CATEGORIES]
    }
  };

  if (isConfigured && supabase) {
    try {
      // 1. Grava a escola
      assertOk(await supabase.from('schools').insert(schoolData), 'criar a escola');

      try {
        // 2. Cria conta de acesso do gestor via cliente secundário (sem deslogar superadmin)
        const secClient = getSecondarySupabase();
        const { data: authData, error: authErr } = await secClient.auth.signUp({
          email: cleanEmail,
          password: userPassword
        });
        if (authErr) throw new Error(`Não foi possível criar o acesso do gestor: ${authErr.message}`);
        if (!authData?.user) throw new Error('Não foi possível criar o acesso do gestor.');

        assertOk(await supabase.from('profiles').insert({
          id: authData.user.id,
          email: cleanEmail,
          name: `Gestor (${name})`,
          role: 'school_admin',
          school_id: schoolId,
          school_name: name,
          active: true
        }), 'criar o perfil do gestor');
      } catch (setupErr) {
        // Evita deixar uma escola sem gestor no banco
        await supabase.from('schools').delete().eq('id', schoolId);
        throw setupErr;
      }

      // Tenta também disparar o e-mail como alternativa adicional
      try {
        await getSecondarySupabase().auth.resetPasswordForEmail(cleanEmail, {
          redirectTo: `${window.location.origin}/public/index.html#/login`
        });
      } catch (e) {
        console.warn('Envio de e-mail opcional falhou:', e);
      }

      pingHeartbeat();
    } catch (err) {
      console.error('Erro de criação no Supabase:', err.message);
      throw err;
    }
  }

  const locals = getLocalSchools();
  locals.unshift({ ...schoolData, created_at: new Date().toISOString() });
  saveLocalSchools(locals);

  return { ...schoolData, generatedPassword: userPassword };
}

/**
 * Altera ou define diretamente a senha do gestor de uma escola sem depender de e-mail
 */
export async function setSchoolManagerPassword(email, newPassword) {
  const cleanEmail = email.trim().toLowerCase();
  if (isConfigured && supabase) {
    try {
      const { data, error } = await supabase.rpc('admin_set_user_password', {
        user_email: cleanEmail,
        new_password: newPassword
      });
      if (error) throw new Error(error.message || 'Erro ao alterar senha.');
      if (data && data.success === false) throw new Error(data.message || 'Não foi possível alterar a senha.');
      return true;
    } catch (e) {
      console.error(e);
      throw e;
    }
  }
  return true;
}


/**
 * Ativa ou desativa uma escola
 */
export async function toggleSchoolStatus(schoolId, newStatus) {
  if (isConfigured && supabase) {
    try {
      assertOk(await supabase.from('schools').update({ status: newStatus }).eq('id', schoolId), 'alterar o status da escola');
      pingHeartbeat();
    } catch (e) {
      console.error(e);
      throw e;
    }
  }

  const locals = getLocalSchools();
  const found = locals.find(s => s.id === schoolId);
  if (found) {
    found.status = newStatus;
    saveLocalSchools(locals);
  }
  return true;
}

/**
 * Reenvia o e-mail de convite
 */
export async function resendSchoolInvite(email) {
  if (isConfigured && supabase) {
    try {
      const sec = getSecondarySupabase();
      await sec.auth.resetPasswordForEmail(email, {
        redirectTo: `${window.location.origin}/public/index.html#/login`
      });
      return true;
    } catch (e) {
      console.warn(e);
    }
  }
  return true;
}

/**
 * Atualiza configurações da escola
 */
export async function updateSchoolSettings(schoolId, settings) {
  if (isConfigured && supabase) {
    // RPC com SECURITY DEFINER: gestores não têm UPDATE direto em 'schools' (RLS),
    // e o update direto falharia silenciosamente sem salvar nada.
    const { error } = await supabase.rpc('update_school_settings', {
      p_school_id: schoolId,
      p_settings: settings
    });
    if (error) {
      console.error('Erro ao salvar configurações:', error);
      throw new Error(error.message || 'Não foi possível salvar as configurações no servidor.');
    }
    pingHeartbeat();
  }

  const locals = getLocalSchools();
  const found = locals.find(s => s.id === schoolId);
  if (found) {
    found.settings = { ...found.settings, ...settings };
    saveLocalSchools(locals);
  }
  return true;
}

/**
 * CATEGORIES MANAGEMENT (CRUD)
 */
export async function listCategories(schoolId) {
  const school = await getSchool(schoolId);
  const categories = school?.settings?.categories;
  if (Array.isArray(categories) && categories.length > 0) {
    return categories;
  }
  return [...DEFAULT_CATEGORIES];
}

export async function addCategory(schoolId, categoryName) {
  const clean = categoryName.trim();
  if (!clean) throw new Error('O nome da categoria não pode ser vazio.');

  const current = await listCategories(schoolId);
  if (current.some(c => c.toLowerCase() === clean.toLowerCase())) {
    throw new Error(`A categoria "${clean}" já existe.`);
  }

  const updated = [...current, clean];
  const school = await getSchool(schoolId);
  const newSettings = { ...(school?.settings || {}), categories: updated };
  await updateSchoolSettings(schoolId, newSettings);
  return updated;
}

export async function updateCategory(schoolId, oldName, newName) {
  const cleanNew = newName.trim();
  if (!cleanNew) throw new Error('O novo nome não pode ser vazio.');

  const current = await listCategories(schoolId);
  const idx = current.findIndex(c => c.toLowerCase() === oldName.trim().toLowerCase());
  if (idx === -1) throw new Error('Categoria original não encontrada.');

  current[idx] = cleanNew;
  const school = await getSchool(schoolId);
  const newSettings = { ...(school?.settings || {}), categories: current };
  await updateSchoolSettings(schoolId, newSettings);

  if (isConfigured && supabase) {
    try {
      assertOk(await supabase.from('books').update({ category: cleanNew }).eq('school_id', schoolId).eq('category', oldName), 'atualizar os livros da categoria');
    } catch (e) {
      console.error(e);
      throw e;
    }
  }

  try {
    const rawBooks = localStorage.getItem('biblio_local_books_' + schoolId);
    if (rawBooks) {
      const books = JSON.parse(rawBooks);
      books.forEach(b => {
        if (b.category === oldName) b.category = cleanNew;
      });
      localStorage.setItem('biblio_local_books_' + schoolId, JSON.stringify(books));
    }
  } catch (e) {
    console.warn(e);
  }

  return current;
}

export async function deleteCategory(schoolId, categoryName) {
  const current = await listCategories(schoolId);
  const filtered = current.filter(c => c.toLowerCase() !== categoryName.trim().toLowerCase());
  if (filtered.length === current.length) return current;

  const school = await getSchool(schoolId);
  const newSettings = { ...(school?.settings || {}), categories: filtered };
  await updateSchoolSettings(schoolId, newSettings);

  if (isConfigured && supabase) {
    try {
      assertOk(await supabase.from('books').update({ category: 'Outros' }).eq('school_id', schoolId).eq('category', categoryName), 'mover os livros da categoria excluída');
    } catch (e) {
      console.error(e);
      throw e;
    }
  }

  try {
    const rawBooks = localStorage.getItem('biblio_local_books_' + schoolId);
    if (rawBooks) {
      const books = JSON.parse(rawBooks);
      books.forEach(b => {
        if (b.category === categoryName) b.category = 'Outros';
      });
      localStorage.setItem('biblio_local_books_' + schoolId, JSON.stringify(books));
    }
  } catch (e) {
    console.warn(e);
  }

  return filtered;
}

/**
 * STAFF MANAGEMENT (Funcionários e Bibliotecários da Escola)
 */
function getLocalStaff(schoolId) {
  const data = localStorage.getItem(STAFF_KEY + schoolId);
  return data ? JSON.parse(data) : [];
}

function saveLocalStaff(schoolId, list) {
  localStorage.setItem(STAFF_KEY + schoolId, JSON.stringify(list));
}

export async function listStaff(schoolId) {
  if (isConfigured && supabase) {
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('school_id', schoolId)
        .eq('role', 'staff')
        .order('name');

      if (data && !error) {
        return data.map(d => ({
          id: d.id,
          name: d.name,
          email: d.email,
          jobTitle: d.job_title || 'Bibliotecário',
          role: d.role,
          active: d.active,
          schoolId: d.school_id
        }));
      }
    } catch (e) {
      console.warn('Fallback local staff:', e.message);
    }
  }
  return getLocalStaff(schoolId);
}

export async function createStaff(schoolId, { name, email, jobTitle = 'Bibliotecário' }) {
  const cleanEmail = email.trim().toLowerCase();
  const cleanName = name.trim();
  if (!cleanEmail || !cleanName) throw new Error('Nome e e-mail são obrigatórios.');

  const staffList = await listStaff(schoolId);
  if (staffList.some(s => s.email.toLowerCase() === cleanEmail)) {
    throw new Error(`O e-mail "${cleanEmail}" já está cadastrado para um funcionário desta escola.`);
  }

  const staffId = 'staff-' + Date.now();
  const staffObj = {
    id: staffId,
    name: cleanName,
    email: cleanEmail,
    jobTitle: jobTitle.trim() || 'Bibliotecário',
    role: 'staff',
    schoolId,
    active: true,
    created_at: new Date().toISOString()
  };

  if (isConfigured && supabase) {
    try {
      const secClient = getSecondarySupabase();
      const tempPass = 'Staff#' + Math.random().toString(36).substring(2, 10);
      const { data: authData, error: authErr } = await secClient.auth.signUp({
        email: cleanEmail,
        password: tempPass
      });

      if (authErr) throw new Error(`Não foi possível criar o acesso do funcionário: ${authErr.message}`);
      if (!authData?.user) throw new Error('Não foi possível criar o acesso do funcionário.');

      staffObj.id = authData.user.id;
      assertOk(await supabase.rpc('create_staff_profile', {
        p_user_id: authData.user.id,
        p_email: cleanEmail,
        p_name: cleanName,
        p_job_title: staffObj.jobTitle,
        p_school_id: schoolId
      }), 'criar o perfil do funcionário');

      await secClient.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: `${window.location.origin}/public/index.html#/login`
      });
      pingHeartbeat();
    } catch (authErr) {
      console.error('Erro ao criar funcionário no Supabase:', authErr.message);
      throw authErr;
    }
  }

  const locals = getLocalStaff(schoolId);
  locals.unshift(staffObj);
  saveLocalStaff(schoolId, locals);

  return staffObj;
}

export async function toggleStaffStatus(schoolId, staffId, newStatus) {
  if (isConfigured && supabase) {
    try {
      assertOk(await supabase.rpc('set_staff_active', { p_staff_id: staffId, p_active: newStatus }), 'alterar o status do funcionário');
      pingHeartbeat();
    } catch (e) {
      console.error(e);
      throw e;
    }
  }

  const locals = getLocalStaff(schoolId);
  const found = locals.find(s => s.id === staffId);
  if (found) {
    found.active = newStatus;
    saveLocalStaff(schoolId, locals);
  }
  return true;
}

export async function resendStaffInvite(email) {
  if (isConfigured && supabase) {
    try {
      const sec = getSecondarySupabase();
      await sec.auth.resetPasswordForEmail(email.trim().toLowerCase(), {
        redirectTo: `${window.location.origin}/public/index.html#/login`
      });
      return true;
    } catch (e) {
      console.warn(e);
    }
  }
  return true;
}

export async function deleteStaff(schoolId, staffId) {
  if (isConfigured && supabase) {
    try {
      assertOk(await supabase.rpc('delete_staff_profile', { p_staff_id: staffId }), 'excluir o funcionário');
      pingHeartbeat();
    } catch (e) {
      console.error(e);
      throw e;
    }
  }
  const locals = getLocalStaff(schoolId);
  const filtered = locals.filter(s => s.id !== staffId);
  saveLocalStaff(schoolId, filtered);
  return true;
}
