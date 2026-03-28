'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { ExternalLink, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { createClient } from '@/lib/supabase/client'
import type { Client } from '@/types/supabase'

const STATUS_STYLES: Record<Client['status'], string> = {
  new: 'bg-blue-100 text-blue-800',
  contacted: 'bg-yellow-100 text-yellow-800',
  converted: 'bg-green-100 text-green-800',
}

export default function DashboardQuotePage() {
  const [leads, setLeads] = useState<Client[]>([])
  const [loading, setLoading] = useState(true)

  const fetchLeads = async () => {
    setLoading(true)
    const supabase = createClient()
    const { data } = await supabase
      .from('clients')
      .select('*')
      .order('created_at', { ascending: false })
    setLeads(data ?? [])
    setLoading(false)
  }

  useEffect(() => {
    fetchLeads()
  }, [])

  const updateStatus = async (id: string, status: Client['status']) => {
    const supabase = createClient()
    await supabase.from('clients').update({ status }).eq('id', id)
    setLeads((prev) => prev.map((l) => (l.id === id ? { ...l, status } : l)))
  }

  return (
    <div className="p-6 space-y-8 max-w-7xl">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Quote Tool</h1>
          <p className="text-muted-foreground text-sm mt-0.5">Manage and send aerial quotes.</p>
        </div>
        <Link href="/quote" target="_blank">
          <Button variant="outline" size="sm">
            <ExternalLink className="h-4 w-4 mr-2" />
            Open Quote Tool
          </Button>
        </Link>
      </div>

      {/* Embedded quote tool iframe */}
      <div className="rounded-xl border overflow-hidden shadow-sm bg-white">
        <div className="px-4 py-3 border-b bg-muted/30">
          <p className="text-sm font-medium text-muted-foreground">Live Quote Preview</p>
        </div>
        <iframe
          src="/quote"
          className="w-full"
          style={{ height: '600px', border: 'none' }}
          title="Quote Tool"
        />
      </div>

      {/* Leads table */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">Quote Submissions</h2>
          <Button variant="ghost" size="sm" onClick={fetchLeads} disabled={loading}>
            <RefreshCw className={`h-4 w-4 mr-2 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>

        <div className="rounded-xl border overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/40">
                  <th className="text-left px-4 py-3 font-medium text-muted-foreground">Name</th>
                  <th className="text-left px-4 py-3 font-medium text-muted-foreground">Phone</th>
                  <th className="text-left px-4 py-3 font-medium text-muted-foreground">Email</th>
                  <th className="text-right px-4 py-3 font-medium text-muted-foreground">Sq Ft</th>
                  <th className="text-right px-4 py-3 font-medium text-muted-foreground">
                    Est. Value
                  </th>
                  <th className="text-left px-4 py-3 font-medium text-muted-foreground">Add-ons</th>
                  <th className="text-left px-4 py-3 font-medium text-muted-foreground">Date</th>
                  <th className="text-left px-4 py-3 font-medium text-muted-foreground">Status</th>
                </tr>
              </thead>
              <tbody>
                {loading && (
                  <tr>
                    <td colSpan={8} className="text-center py-12 text-muted-foreground">
                      Loading…
                    </td>
                  </tr>
                )}
                {!loading && leads.length === 0 && (
                  <tr>
                    <td colSpan={8} className="text-center py-12 text-muted-foreground">
                      No submissions yet. Share{' '}
                      <Link href="/quote" className="text-green-700 underline" target="_blank">
                        /quote
                      </Link>{' '}
                      with a customer to get started.
                    </td>
                  </tr>
                )}
                {leads.map((lead) => (
                  <LeadRow key={lead.id} lead={lead} onStatusChange={updateStatus} />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}

function LeadRow({
  lead,
  onStatusChange,
}: {
  lead: Client
  onStatusChange: (id: string, status: Client['status']) => void
}) {
  const date = new Date(lead.created_at).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })

  const monthlyValue = lead.estimated_rate * 4

  return (
    <tr className="border-b last:border-0 hover:bg-muted/20 transition-colors">
      <td className="px-4 py-3 font-medium">{lead.name}</td>
      <td className="px-4 py-3 text-muted-foreground">
        <a href={`tel:${lead.phone}`} className="hover:text-foreground transition-colors">
          {lead.phone}
        </a>
      </td>
      <td className="px-4 py-3 text-muted-foreground">
        <a href={`mailto:${lead.email}`} className="hover:text-foreground transition-colors">
          {lead.email}
        </a>
      </td>
      <td className="px-4 py-3 text-right tabular-nums">
        {lead.sqft.toLocaleString()}
      </td>
      <td className="px-4 py-3 text-right tabular-nums font-semibold text-green-700">
        ${monthlyValue.toFixed(2)}/mo
      </td>
      <td className="px-4 py-3">
        {lead.add_ons && lead.add_ons.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {lead.add_ons.map((a) => (
              <Badge key={a} variant="secondary" className="text-xs">
                {a}
              </Badge>
            ))}
          </div>
        ) : (
          <span className="text-muted-foreground text-xs">None</span>
        )}
      </td>
      <td className="px-4 py-3 text-muted-foreground whitespace-nowrap">{date}</td>
      <td className="px-4 py-3">
        <select
          value={lead.status}
          onChange={(e) => onStatusChange(lead.id, e.target.value as Client['status'])}
          className={`text-xs font-semibold px-2 py-1 rounded-full border-0 cursor-pointer focus:ring-2 focus:ring-ring ${STATUS_STYLES[lead.status]}`}
        >
          <option value="new">New</option>
          <option value="contacted">Contacted</option>
          <option value="converted">Converted</option>
        </select>
      </td>
    </tr>
  )
}
