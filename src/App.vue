<template>
  <RouterView :key="$route.path" />
  <SessionLock v-if="sessionLocked && $route.name === 'Editor'" />
</template>

<script setup lang="ts">
import { defineAsyncComponent, onBeforeUnmount, watchEffect } from 'vue'
import { useRoute } from 'vue-router'
import { checkSession, hasSharedLogin, sessionLocked } from '@/api/client'

const SessionLock = defineAsyncComponent(() => import('./views/SessionLock.vue'))
const route = useRoute()
for (const event of ['storage', 'pageshow', 'focus']) window.addEventListener(event, checkSession)
onBeforeUnmount(() => {
  for (const event of ['storage', 'pageshow', 'focus']) window.removeEventListener(event, checkSession)
})
watchEffect(() => {
  if (sessionLocked.value && route.name === 'Dashboard') {
    window.location.replace(hasSharedLogin.value ? '/dashboard' : '/login')
  }
})
</script>
