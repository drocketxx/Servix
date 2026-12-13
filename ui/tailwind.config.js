/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{vue,js,ts,jsx,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        bg: 'var(--servix-bg, #0f172a)',
        navy: 'var(--servix-navy, #0b1220)',
        card: 'var(--servix-card, #1e293b)',
        input: 'var(--servix-input, #0b1220)',
        blue: {
          DEFAULT: '#2563eb',
          50: '#eff6ff',
          100: '#dbeafe',
          400: '#60a5fa',
          500: '#3b82f6',
          600: '#2563eb',
          700: '#1d4ed8',
        },
        cyan: {
          DEFAULT: '#14b8a6',
          400: '#2dd4bf',
          500: '#14b8a6',
          600: '#0d9488',
        },
        white: 'var(--servix-fg, #FFFFFF)',
        surface: 'var(--servix-navy, #0b1220)',
        border: 'var(--servix-border, #334155)',
        'border-light': 'var(--servix-border-light, #475569)',
        'border-strong': 'var(--servix-border-strong, #64748b)',
        muted: 'var(--servix-muted, #94a3b8)',
      },
      fontFamily: {
        sans: ['Inter', 'Kanit', 'Noto Sans Thai', 'sans-serif'],
      },
      boxShadow: {
        card: '0 1px 3px rgba(0,0,0,0.3)',
        modal: '0 25px 50px -12px rgba(0,0,0,0.6)',
      },
    },
  },
  plugins: [],
}
