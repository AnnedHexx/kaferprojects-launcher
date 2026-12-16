'use client'

import { useState } from 'react'
import { Ban, Check, Shield, Trash2, UserPlus, X } from 'lucide-react'
import { type AdminConfig } from '@/lib/admin-config'
import { applyStaffChange } from '@/lib/remote-config'
import { isAdminGamertag } from '@/lib/roles'

type Props = {
  gamertag: string
  config: AdminConfig
  onChange: (config: AdminConfig) => void
  onClose: () => void
}

type Status = { text: string; error?: boolean }

export function AdminPanel({ gamertag, config, onChange, onClose }: Props) {
  const [banTag, setBanTag] = useState('')
  const [banXuid, setBanXuid] = useState('')
  const [banReason, setBanReason] = useState('')
  const [newAdmin, setNewAdmin] = useState('')
  const [status, setStatus] = useState<Status | null>(null)
  const [busy] = useState(false)
  // Solo el dueño raíz puede dar de baja a un administrador del panel.
  const canRemoveAdmins = isAdminGamertag(gamertag)

  function update(next: AdminConfig) {
    const previous = config
    const stamped = { ...next, updatedAt: new Date().toISOString() }
    onChange(stamped)
    // Se publica al instante por el relay (el staff vive en su propio archivo,
    // de unos pocos bytes), así que el cambio llega al resto de launchers en
    // segundos y la respuesta es inmediata.
    setStatus({ text: 'Guardando cambios…' })
    void applyStaffChange(gamertag, stamped.admins, stamped.bans)
      .then((staff) => {
        // Solo se fusiona el trozo de staff: instancias, perfiles y cuentas
        // siguen mandando la nube, que es mucho más grande que esto.
        if (staff) onChange({ ...stamped, admins: staff.admins, bans: staff.bans })
        setStatus({ text: 'Cambios aplicados en todos los launchers.' })
      })
      .catch(() => {
        // No se guardó: se revierte para no dejar en pantalla una lista que la
        // nube no tiene (el sondeo la volvería a poner en unos segundos).
        onChange(previous)
        setStatus({ text: 'No se pudo publicar el cambio en la nube.', error: true })
      })
  }

  function addBan() {
    const tag = banTag.trim()
    const xuid = banXuid.trim()
    if (!tag && !xuid) {
      setStatus({ text: 'Indica un gamertag o un XUID para banear.', error: true })
      return
    }
    if (tag && tag.toLowerCase() === gamertag.toLowerCase()) {
      setStatus({ text: 'No puedes banear tu propia cuenta.', error: true })
      return
    }
    const exists = config.bans.some(
      (entry) =>
        (tag && entry.gamertag && entry.gamertag.toLowerCase() === tag.toLowerCase()) ||
        (xuid && entry.xuid === xuid),
    )
    if (exists) {
      setStatus({ text: 'Ese usuario ya está baneado.', error: true })
      return
    }
    update({
      ...config,
      bans: [
        {
          ...(tag ? { gamertag: tag } : {}),
          ...(xuid ? { xuid } : {}),
          ...(banReason.trim() ? { reason: banReason.trim() } : {}),
          at: new Date().toISOString(),
        },
        ...config.bans,
      ],
    })
    setBanTag('')
    setBanXuid('')
    setBanReason('')
    setStatus({ text: 'Usuario añadido a la lista de baneos en este equipo.' })
  }

  function removeBan(index: number) {
    update({ ...config, bans: config.bans.filter((_, i) => i !== index) })
    setStatus({ text: 'Baneo eliminado.' })
  }

  function addAdmin() {
    const tag = newAdmin.trim().toLowerCase()
    if (!tag) return
    if (config.admins.includes(tag)) {
      setStatus({ text: 'Ese usuario ya es administrador.', error: true })
      return
    }
    update({ ...config, admins: [...config.admins, tag] })
    setNewAdmin('')
    setStatus({ text: 'Administrador añadido en este equipo.' })
  }

  function removeAdmin(tag: string) {
    if (tag.toLowerCase() === gamertag.toLowerCase()) {
      setStatus({ text: 'No puedes quitarte a ti mismo del panel.', error: true })
      return
    }
    update({ ...config, admins: config.admins.filter((entry) => entry !== tag) })
    setStatus({ text: 'Administrador eliminado.' })
  }

  return (
    <div className="server-modal-backdrop" onClick={onClose}>
      <section className="admin-panel" onClick={(event) => event.stopPropagation()} aria-label="Panel de administración">
        <header className="admin-head">
          <div>
            <h2><Shield /> Panel de administración</h2>
            <p>Control de usuarios, baneos y administradores.</p>
          </div>
          <button className="btn-ghost" onClick={onClose} aria-label="Cerrar panel">
            <X />
          </button>
        </header>

        <div className="admin-body">
          <section className="admin-card">
            <h3><Ban /> Banear usuario</h3>
            <p>
              Un usuario baneado no podrá entrar: verá un aviso con el motivo («Has sido baneado por: …») antes de
              reiniciar su launcher y, si lo está usando ahora mismo, ese aviso aparece en pocos segundos.
              Puedes usar el gamertag, el XUID o ambos.
            </p>
            <div className="admin-grid">
              <input
                value={banTag}
                onChange={(event) => setBanTag(event.target.value)}
                placeholder="Gamertag (ej. Steve)"
              />
              <input
                value={banXuid}
                onChange={(event) => setBanXuid(event.target.value)}
                placeholder="XUID (opcional)"
              />
            </div>
            <input
              value={banReason}
              onChange={(event) => setBanReason(event.target.value)}
              placeholder="Motivo del baneo (opcional)"
            />
            <div className="admin-actions">
              <button className="btn-primary" onClick={addBan} disabled={busy}>
                <Ban /> Banear
              </button>
            </div>
            <ul className="admin-list">
              {config.bans.length === 0 && <li className="admin-empty">No hay usuarios baneados.</li>}
              {config.bans.map((entry, index) => (
                <li className="admin-item" key={`${entry.gamertag || entry.xuid}-${index}`}>
                  <div className="admin-item-main">
                    <strong>{entry.gamertag || entry.xuid}</strong>
                    <span>
                      {entry.gamertag && entry.xuid ? `XUID ${entry.xuid} · ` : ''}
                      {entry.reason || 'Sin motivo indicado'}
                    </span>
                  </div>
                  <button className="btn-ghost" onClick={() => removeBan(index)} aria-label="Quitar baneo">
                    <Trash2 />
                  </button>
                </li>
              ))}
            </ul>
          </section>

          <section className="admin-card">
            <h3><UserPlus /> Administradores</h3>
            <p>
              Los administradores ven este panel y pueden gestionar usuarios y configuración.
              {canRemoveAdmins
                ? ' Puedes añadir y quitar administradores.'
                : ' Solo el dueño del proyecto puede quitar administradores.'}
            </p>
            <div className="admin-actions">
              <input
                value={newAdmin}
                onChange={(event) => setNewAdmin(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') addAdmin() }}
                placeholder="Gamertag del nuevo admin"
              />
              <button className="btn-primary" onClick={addAdmin} disabled={busy}>
                <UserPlus /> Añadir
              </button>
            </div>
            <ul className="admin-list">
              {config.admins.length === 0 && <li className="admin-empty">No hay administradores adicionales.</li>}
              {config.admins.map((tag) => (
                <li className="admin-item" key={tag}>
                  <div className="admin-item-main">
                    <strong>{tag}</strong>
                    <span>Administrador</span>
                  </div>
                  {canRemoveAdmins && (
                    <button className="btn-ghost" onClick={() => removeAdmin(tag)} aria-label={`Quitar admin ${tag}`}>
                      <Trash2 />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>

          {status && <p className={`admin-status ${status.error ? 'error' : ''}`}>{status.text}</p>}
          <p className="admin-status admin-saved-note">
            <Check /> Los cambios se aplican al instante y se sincronizan solos con los demás launchers en pocos segundos.
          </p>
        </div>
      </section>
    </div>
  )
}
