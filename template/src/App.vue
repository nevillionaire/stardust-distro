<script setup>
import { ref, onMounted, provide } from 'vue'
import { RouterView, useRoute } from 'vue-router'
import NavBar from './components/NavBar.vue'

const route = useRoute()

// Theme management
const theme = ref(localStorage.getItem('theme') || 'light')

// Red logo on the light theme, white logo on the dark theme.
const FAVICONS = {
  light: '/plausemusic/images/favicon-red.png',
  dark: '/plausemusic/images/favicon.png'
}

const applyFavicon = (value) => {
  const link = document.querySelector('link[rel="icon"]')
  if (link) link.href = FAVICONS[value] || FAVICONS.light
}

const toggleTheme = () => {
  theme.value = theme.value === 'light' ? 'dark' : 'light'
  localStorage.setItem('theme', theme.value)
  document.documentElement.setAttribute('data-theme', theme.value)
  applyFavicon(theme.value)
}

onMounted(() => {
  // Set initial theme
  document.documentElement.setAttribute('data-theme', theme.value)
  applyFavicon(theme.value)
})

// Provide theme controls to child components
provide('theme', {
  current: theme,
  toggle: toggleTheme
})
</script>

<template>
  <div id="app">
    <NavBar v-if="route.path !== '/'" @toggle-theme="toggleTheme" :current-theme="theme" />

    <main class="main-content" :style="route.path === '/' ? 'padding-top: 0' : ''">
      <RouterView v-slot="{ Component }">
        <transition name="fade" mode="out-in">
          <component :is="Component" />
        </transition>
      </RouterView>
    </main>
  </div>
</template>

<style scoped>
#app {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}

.main-content {
  flex: 1;
  padding-top: 64px; /* Height of navbar */
}

/* Page transitions */
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>