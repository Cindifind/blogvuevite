// src/stores/user.js
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'
import initArgon2, { argon2HashDefault, argon2_hash_with_salt } from '../wasm/argon2_wasm.js'

let wasmInitialized = false
let argon2HashEmail = null
let argon2HashWithSalt = null

async function initWasm() {
    if (wasmInitialized) return true
    try {
        const wasmUrl = new URL('../wasm/argon2_wasm_bg.wasm', import.meta.url)
        await initArgon2(wasmUrl)

        argon2HashEmail = argon2HashDefault
        argon2HashWithSalt = argon2_hash_with_salt
        
        if (typeof argon2HashEmail !== 'function' || typeof argon2HashWithSalt !== 'function') {
            throw new Error('无法从 WASM 模块获取哈希函数')
        }
        
        wasmInitialized = true
        console.log('WASM 模块初始化成功')
        return true
    } catch (error) {
        console.error('WASM 模块初始化失败:', error)
        return false
    }
}

// 注册密码 hash：hash(email + 用户输入密码)，静态盐由 WASM 默认盐方法内部隐含使用
export async function hashRegisterPassword(email, password) {
    const initialized = await initWasm()
    if (!initialized) {
        throw new Error('WASM 初始化失败')
    }
    // 统一去除邮箱首尾空格，与登录侧保持一致
    return argon2HashEmail(String(email).trim() + password)
}

// 从 localStorage 获取 accessToken（辅助函数）
function getSavedToken() {
    return localStorage.getItem('accessToken')
}

// 从 localStorage 获取 refreshToken（辅助函数）
function getSavedRefreshToken() {
    return localStorage.getItem('refreshToken')
}

// 从 localStorage 获取用户信息（辅助函数）
function getSavedUserInfo() {
    const userInfoStr = localStorage.getItem('userInfo')
    if (userInfoStr) {
        try {
            return JSON.parse(userInfoStr)
        } catch (e) {
            console.error('解析用户信息失败', e)
            return null
        }
    }
    return null
}

function clearAllClientCache() {
    if (typeof window === 'undefined') return

    try {
        localStorage.clear()
    } catch (e) {}

    try {
        sessionStorage.clear()
    } catch (e) {}

    try {
        if (typeof caches !== 'undefined' && caches?.keys) {
            caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k)))).catch(() => {})
        }
    } catch (e) {}

    try {
        if (navigator?.serviceWorker?.getRegistrations) {
            navigator.serviceWorker.getRegistrations().then(regs => Promise.all(regs.map(r => r.unregister()))).catch(() => {})
        }
    } catch (e) {}

    try {
        if (window.indexedDB) {
            if (indexedDB.databases) {
                indexedDB.databases().then(dbs => {
                    dbs.forEach(db => {
                        if (db?.name) indexedDB.deleteDatabase(db.name)
                    })
                }).catch(() => {})
            }
        }
    } catch (e) {}
}

export const useUserStore = defineStore('user', () => {
    // 响应式数据
    const token = ref(getSavedToken())
    const refreshToken = ref(getSavedRefreshToken())
    const userInfo = ref(getSavedUserInfo())
    const isLoading = ref(false)
    const isRefreshing = ref(false)

    // 计算属性：是否已登录
    const isLoggedIn = computed(() => !!token.value)

    // 登录函数
    async function login(email, password) {
        isLoading.value = true
        
        try {
            const initialized = await initWasm()
            if (!initialized) {
                throw new Error('WASM 初始化失败')
            }
            
            // 统一去除邮箱首尾空格，避免注册与登录输入差异导致哈希不一致
            const normalizedEmail = String(email).trim()

            // 第一步：用 email 计算 hash（WASM 默认盐方法，内部已含静态盐）
            const emailHash = argon2HashEmail(normalizedEmail)
            console.log('Email hash:', emailHash)

            // 第二步：内层 hash H =（email + 用户输入的密码 + WASM 内部静态盐）的 hash
            // 与注册时存入数据库的 H 保持一致；不依赖一次性盐，先算好以留足 5 秒窗口
            const passwordInnerHash = argon2HashEmail(normalizedEmail + password)
            console.log('密码内层 hash:', passwordInnerHash)
            
            const getsaltResponse = await fetch(`https://muqingxi.com:2345/proxy/getsalt?email=${encodeURIComponent(normalizedEmail)}&hash=${encodeURIComponent(emailHash)}`)
            const getsaltData = await getsaltResponse.json()
            
            if (!getsaltResponse.ok || getsaltData.code !== 200) {
                throw new Error(getsaltData.message || '获取盐值失败')
            }
            
            const salt = getsaltData.data
            console.log('获取到的盐值:', salt)
            
            // 第三步：最终 hash =（emailHash + 密码内层 hash + 动态盐 + 静态盐）的 hash
            // 与服务端 UserInfoServer.login 的校验保持一致：
            // Argon2Util.argon2Hash(emailHash + userInfo.getPassword() + cachedSalt, SALT)
            const passwordHash = argon2HashEmail(emailHash + passwordInnerHash + salt)
            console.log('最终密码 hash:', passwordHash)
            
            // 第四步：用 emailHash + password + salt 调用 /login 接口
            const params = new URLSearchParams()
            params.append('emailHash', emailHash)
            params.append('password', passwordHash)
            params.append('salt', salt)
            // const response = await fetch('http://localhost:8080/login', {
            const response = await fetch('https://muqingxi.com:2345/proxy/login', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: params
            })

            const data = await response.json()

            if (response.ok && data.code === 200) {
                // 登录成功，分别保存accessToken和用户信息
                const userToken = data.data.accessToken
                const userInformation = {
                    email: data.data.email || normalizedEmail,
                    name: data.data.name,
                    imgUrl: data.data.imgUrl,
                    grade: data.data.grade,
                    isEnable: data.data.isEnable
                }
                
                console.log('登录成功，准备更新状态:', { userToken, userInformation })
                
                // 更新状态
                token.value = userToken
                userInfo.value = userInformation

                // 保存到 localStorage
                localStorage.setItem('accessToken', userToken)
                localStorage.setItem('refreshToken', data.data.refreshToken || '')
                localStorage.setItem('userInfo', JSON.stringify(userInformation))
                
                console.log('状态更新完成:', { 
                    token: token.value, 
                    userInfo: userInfo.value,
                    localStorage: {
                        accessToken: localStorage.getItem('accessToken'),
                        userInfo: localStorage.getItem('userInfo')
                    }
                })
                
                ElMessage.success('登录成功！')
                return { success: true, data: data.data }
            } else {
                throw new Error(data.message || '登录失败')
            }
        } catch (error) {
            console.error('登录错误:', error)
            ElMessage.error('登录失败: ' + error.message)
            return { success: false, error: error.message }
        } finally {
            isLoading.value = false
        }
    }

    // 进行中的刷新任务（防止并发刷新时重复请求或误判失败）
    let refreshPromise = null

    // 刷新 accessToken
    async function refreshAccessToken() {
        const currentRefreshToken = localStorage.getItem('refreshToken')
        if (!currentRefreshToken) {
            console.warn('没有 refreshToken，无法刷新')
            return { success: false, error: '无刷新令牌' }
        }

        // 已有刷新在进行中：复用同一个 Promise，等待其完成，
        // 避免并发请求把"正在刷新"误判为"刷新失败"
        if (refreshPromise) {
            console.log('正在刷新 token，等待现有刷新完成')
            return refreshPromise
        }

        refreshPromise = doRefreshAccessToken(currentRefreshToken)
        try {
            return await refreshPromise
        } finally {
            refreshPromise = null
        }
    }

    // 实际执行刷新请求
    async function doRefreshAccessToken(currentRefreshToken) {
        isRefreshing.value = true
        try {
            const response = await fetch('https://muqingxi.com:2345/proxy/refresh', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ refreshToken: currentRefreshToken })
            })
            const data = await response.json()

            if (response.ok && data.code === 200) {
                // 更新 accessToken 和 refreshToken
                token.value = data.accessToken
                refreshToken.value = data.refreshToken
                localStorage.setItem('accessToken', data.accessToken)
                localStorage.setItem('refreshToken', data.refreshToken)
                console.log('Token 刷新成功')
                return { success: true, accessToken: data.accessToken }
            } else {
                // 刷新失败，清除登录状态
                clearUserInfo()
                ElMessage.error('登录已过期，请重新登录')
                return { success: false, error: data.message || '刷新失败' }
            }
        } catch (error) {
            console.error('刷新 token 失败:', error)
            clearUserInfo()
            return { success: false, error: error.message }
        } finally {
            isRefreshing.value = false
        }
    }

    // 登出函数
    function logout() {
        clearUserInfo()
        clearAllClientCache()
        ElMessage.success('已退出登录')
    }

    // 更新用户信息
    function setUserInfo(data) {
        const userToken = data.accessToken
        const userInformation = {
            email: data.email,
            name: data.name,
            imgUrl: data.imgUrl,
            grade: data.grade,
            isEnable: data.isEnable
        }

        // 更新状态
        token.value = userToken
        if (data.refreshToken) {
            refreshToken.value = data.refreshToken
            localStorage.setItem('refreshToken', data.refreshToken)
        }
        userInfo.value = userInformation

        // 保存到 localStorage
        localStorage.setItem('accessToken', userToken)
        localStorage.setItem('userInfo', JSON.stringify(userInformation))
    }

    // 清除用户信息
    function clearUserInfo() {
        token.value = null
        refreshToken.value = null
        userInfo.value = null
        localStorage.removeItem('accessToken')
        localStorage.removeItem('refreshToken')
        localStorage.removeItem('userInfo')
    }

    return {
        token,
        refreshToken,
        userInfo,
        isLoggedIn,
        isLoading,
        login,
        logout,
        setUserInfo,
        clearUserInfo,
        refreshAccessToken
    }
})
