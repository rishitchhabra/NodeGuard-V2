package com.nodeguard.agent.filter

/** Minimal IPv4/UDP/DNS helpers: just enough to answer DNS queries inside the filter. */
object Packets {

    fun u16(b: ByteArray, off: Int) = ((b[off].toInt() and 0xFF) shl 8) or (b[off + 1].toInt() and 0xFF)

    private fun put16(b: ByteArray, off: Int, v: Int) {
        b[off] = (v shr 8).toByte(); b[off + 1] = v.toByte()
    }

    /** Build an IPv4 + UDP packet (UDP checksum 0 is valid on IPv4). */
    fun udp(src: ByteArray, srcPort: Int, dst: ByteArray, dstPort: Int, payload: ByteArray): ByteArray {
        val total = 28 + payload.size
        val p = ByteArray(total)
        p[0] = 0x45
        put16(p, 2, total)
        put16(p, 4, (System.nanoTime() and 0xFFFF).toInt())
        p[6] = 0x40 // don't fragment
        p[8] = 64   // TTL
        p[9] = 17   // UDP
        System.arraycopy(src, 0, p, 12, 4)
        System.arraycopy(dst, 0, p, 16, 4)
        put16(p, 10, ipChecksum(p, 20))
        put16(p, 20, srcPort)
        put16(p, 22, dstPort)
        put16(p, 24, 8 + payload.size)
        System.arraycopy(payload, 0, p, 28, payload.size)
        return p
    }

    private fun ipChecksum(b: ByteArray, len: Int): Int {
        var sum = 0
        var i = 0
        while (i < len) {
            if (i != 10) sum += u16(b, i)
            i += 2
        }
        while (sum shr 16 != 0) sum = (sum and 0xFFFF) + (sum shr 16)
        return sum.inv() and 0xFFFF
    }

    class Question(val name: String, val end: Int, val type: Int)

    /** Parse the first question of a DNS query. */
    fun question(q: ByteArray): Question? {
        if (q.size < 12 || u16(q, 4) == 0) return null
        val sb = StringBuilder()
        var i = 12
        while (i < q.size) {
            val len = q[i].toInt() and 0xFF
            if (len == 0) { i++; break }
            if (len and 0xC0 != 0 || i + 1 + len > q.size) return null // compression not expected in queries
            if (sb.isNotEmpty()) sb.append('.')
            for (k in 1..len) sb.append((q[i + k].toInt() and 0xFF).toChar())
            i += len + 1
        }
        if (i + 4 > q.size || sb.isEmpty()) return null
        return Question(sb.toString().lowercase(), i + 4, u16(q, i))
    }

    /**
     * Lower every record's TTL in a DNS response to at most [max] seconds (EDNS OPT records untouched).
     * Returns the packet unchanged if it can't be parsed.
     */
    fun capTtl(r: ByteArray, max: Int): ByteArray {
        try {
            if (r.size < 12) return r
            val qd = u16(r, 4)
            val rrs = u16(r, 6) + u16(r, 8) + u16(r, 10)
            var i = 12
            repeat(qd) { i = skipName(r, i) + 4 }
            repeat(rrs) {
                i = skipName(r, i)
                if (i + 10 > r.size) return r
                val type = u16(r, i)
                val ttlOff = i + 4
                if (type != 41) {
                    val ttl = ((r[ttlOff].toLong() and 0xFF) shl 24) or ((r[ttlOff + 1].toLong() and 0xFF) shl 16) or
                        ((r[ttlOff + 2].toLong() and 0xFF) shl 8) or (r[ttlOff + 3].toLong() and 0xFF)
                    if (ttl > max) { r[ttlOff] = 0; r[ttlOff + 1] = 0; put16(r, ttlOff + 2, max) }
                }
                i += 10 + u16(r, i + 8)
            }
        } catch (_: Exception) { }
        return r
    }

    private fun skipName(b: ByteArray, start: Int): Int {
        var i = start
        while (i < b.size) {
            val len = b[i].toInt() and 0xFF
            when {
                len == 0 -> return i + 1
                len and 0xC0 == 0xC0 -> return i + 2 // compression pointer ends the name
                else -> i += len + 1
            }
        }
        throw IndexOutOfBoundsException()
    }

    /** NXDOMAIN answer for a blocked name ("this site does not exist"). */
    fun blocked(query: ByteArray, q: Question): ByteArray {
        val r = query.copyOf(q.end)
        r[2] = (0x80 or (query[2].toInt() and 0x79)).toByte() // QR=1, keep opcode + RD
        r[3] = 0x83.toByte()                                   // RA=1, RCODE=3 (NXDOMAIN)
        put16(r, 6, 0); put16(r, 8, 0); put16(r, 10, 0)        // no answer / authority / additional
        return r
    }
}
