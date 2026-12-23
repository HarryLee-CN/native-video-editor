import { createPinia } from 'pinia'
import { createApp } from 'vue'
import App from './App.vue'
import './style.css'

if (typeof window !== 'undefined' && window.localStorage.getItem('nve-theme') === 'light') {
  document.documentElement.dataset.theme = 'light'
}

const app = createApp(App)
app.use(createPinia())
app.mount('#app')
