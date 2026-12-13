import { createI18n } from 'vue-i18n'

export type Locale = 'en' | 'th'

const STORAGE_KEY = 'servix_locale'

const messages = {
  en: {
    nav: {
      settings: 'Settings',
      domains: 'Domains',
      general: 'General',
      deployment: 'Deployment',
      application: 'Application',
      deploy: 'Deploy',
      monitoring: 'Monitoring',
      dashboard: 'Dashboard',
      system: 'System',
      lightTheme: 'Light theme',
      darkTheme: 'Dark theme',
      language: 'Language',
      logout: 'Log out',
    },
    common: {
      refresh: 'Refresh',
      loading: 'Loading…',
      save: 'Save',
      cancel: 'Cancel',
      remove: 'Remove',
      retry: 'Retry',
      export: 'Export',
      import: 'Import',
      search: 'Search',
      noData: 'Nothing here yet.',
    },
    routing: {
      title: 'Routing Map',
      subtitle: 'How traffic flows from your domains to the running containers',
      linkDomain: 'Link domain',
      configureCloudflare: 'Configure Cloudflare automatically',
      httpsLetsEncrypt: "HTTPS (Let's Encrypt)",
    },
    dashboard: {
      title: 'Dashboard',
      subtitle: 'Live request log — updates every 2 seconds',      exportCsv: 'Export CSV',
      total: 'Total',
      success: 'Success',
      errors: 'Errors',
      avgMs: 'Avg (ms)',
      rowsPerPage: 'Rows per page',
      page: 'Page {page} of {count}',
    },
  },
  th: {
    nav: {
      settings: 'ตั้งค่า',
      domains: 'โดเมน',
      general: 'ทั่วไป',
      deployment: 'การ Deploy',
      application: 'แอปพลิเคชัน',
      deploy: 'Deploy',
      monitoring: 'การตรวจสอบ',
      dashboard: 'แดชบอร์ด',
      system: 'ระบบ',
      lightTheme: 'ธีมสว่าง',
      darkTheme: 'ธีมมืด',
      language: 'ภาษา',
      logout: 'ออกจากระบบ',
    },
    common: {
      refresh: 'รีเฟรช',
      loading: 'กำลังโหลด…',
      save: 'บันทึก',
      cancel: 'ยกเลิก',
      remove: 'ลบ',
      retry: 'ลองใหม่',
      export: 'ส่งออก',
      import: 'นำเข้า',
      search: 'ค้นหา',
      noData: 'ยังไม่มีข้อมูล',
    },
    routing: {
      title: 'แผนผังการเชื่อมต่อ',
      subtitle: 'เส้นทางทราฟฟิกจากโดเมนของคุณไปยังคอนเทนเนอร์ที่รันอยู่',
      linkDomain: 'เชื่อมต่อโดเมน',
      configureCloudflare: 'ตั้งค่า Cloudflare อัตโนมัติ',
      httpsLetsEncrypt: "HTTPS (Let's Encrypt)",
    },
    dashboard: {
      title: 'แดชบอร์ด',
      subtitle: 'บันทึกคำขอแบบเรียลไทม์ — อัปเดตทุก 2 วินาที',
      exportCsv: 'ส่งออก CSV',
      total: 'ทั้งหมด',
      success: 'สำเร็จ',
      errors: 'ผิดพลาด',
      avgMs: 'เฉลี่ย (ms)',
      rowsPerPage: 'แถวต่อหน้า',
      page: 'หน้า {page} จาก {count}',
    },
  },
}

function initialLocale(): Locale {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === 'th' || stored === 'en') return stored
  } catch {
    /* storage unavailable */
  }
  return navigator.language?.toLowerCase().startsWith('th') ? 'th' : 'en'
}

export const i18n = createI18n({
  legacy: false,
  locale: initialLocale(),
  fallbackLocale: 'en',
  messages,
})

export function setLocale(locale: Locale): void {
  i18n.global.locale.value = locale
  try {
    localStorage.setItem(STORAGE_KEY, locale)
  } catch {
    /* ignore */
  }
}

export function currentLocale(): Locale {
  return i18n.global.locale.value as Locale
}
