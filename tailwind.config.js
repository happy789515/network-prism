/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        cosmos: {
          void: '#030712',
          nebula: '#090F24',
          cyan: '#00F0FF',
          blue: '#3B82F6',
          magenta: '#D946EF',
          amber: '#FACC15',
          crimson: '#FF4D6D',
        },
      },
      fontFamily: {
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas', 'monospace'],
      },
    },
  },
  plugins: [],
};
